import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type {
  BulkRequest,
  BulkResult,
  BulkSkipReason,
  CompanyDetail,
  ContactDetail,
  CreateCompanyRequest,
  CreateContactRequest,
  LawfulBasis,
  UpdateCompanyRequest,
  UpdateContactRequest,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { Prisma } from '../../../generated/prisma/client.js';
import {
  CONTACT_EMAIL_SET,
  type ContactEmailSetEvent,
  LEAD_INPUTS_CHANGED,
  type LeadInputsChangedEvent,
} from '../../../platform/events/domain-events.js';
import { staleVersion } from '../../../platform/http/etag.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { EntitlementService } from '../../billing/index.js';
import { normalizeDomain, SuppressionChecker } from '../../compliance/index.js';
import { normalizeEmail } from '../../identity/domain/index.js';
import { ProspectsQueries } from '../../prospects/index.js';
import {
  diffFields,
  domainFromWebsite,
  isValidEmail,
  isWebmailDomain,
  nextFullName,
  type PersonaRef,
  restoreCutoff,
} from '../domain/index.js';
import {
  admitContact,
  type AdmissionTarget,
  findContact,
  upsertCompany,
} from './contact-admission.js';
import { replaceFieldProvenance } from './field-provenance.js';

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

const emailDomainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1);

function unprocessable(reason: string, message: string, pointer: string): DomainError {
  return new DomainError('UNPROCESSABLE', message, {
    errors: [{ pointer, code: reason.toLowerCase(), message }],
    extensions: { reason },
  });
}

function duplicate(kind: 'contact' | 'company', id: string | null, pointer: string): DomainError {
  const message =
    kind === 'contact'
      ? 'This contact already exists in your workspace.'
      : 'A company with this domain already exists in your workspace.';
  return new DomainError('CONFLICT', message, {
    errors: [{ pointer, code: 'duplicate', message }],
    extensions: { reason: 'DUPLICATE', ...(id ? { [`${kind}Id`]: id } : {}) },
  });
}

const notFound = (what: string) => new DomainError('NOT_FOUND', `${what} not found.`);

/** Shared by contacts and companies: the bulk result and its skips. */
class BulkTally {
  readonly skipped: Array<{ id: string; reason: BulkSkipReason }> = [];
  skip(ids: Iterable<string>, reason: BulkSkipReason) {
    for (const id of ids) this.skipped.push({ id, reason });
  }
}

function storedContacts(tx: Pick<TenantClient, 'contact'>): Promise<number> {
  return tx.contact.count({ where: { deletedAt: null } });
}

/** Adding or restoring may wait for an import batch that holds the contact limit's lock. */
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

/**
 * Manual record management (PRD DISC-05 AC3, DISC-06, ADR-0049): add a contact (lawful basis
 * required) or a company, edit fields with If-Match (each change recorded as MANUAL provenance
 * and audited by field name), and bulk exclude, include, delete (30-day restore) and restore.
 */
@Injectable()
export class RecordsService {
  constructor(
    private readonly queries: ProspectsQueries,
    private readonly entitlements: EntitlementService,
    private readonly suppression: SuppressionChecker,
    private readonly audit: AuditService,
    private readonly events: EventEmitter2,
  ) {}

  // ---------------------------------------------------------------- contacts

  /** DISC-06 AC1: one contact by hand (business contacts only, not suppressed, within the plan). */
  async createContact(
    access: WorkspaceAccess,
    body: CreateContactRequest,
    meta: RequestMeta,
  ): Promise<ContactDetail> {
    const workspaceId = access.workspaceId;
    const email = body.email ?? null;
    if (email) this.assertBusinessEmail(email);
    let domain: string | null = null;
    if (body.companyWebsite) {
      domain = domainFromWebsite(body.companyWebsite);
      if (!domain) {
        throw unprocessable(
          'INVALID_WEBSITE',
          'Enter a website or domain, for example acme.com.',
          '/companyWebsite',
        );
      }
    } else if (email) {
      domain = domainFromWebsite(emailDomainOf(email));
    }
    await this.assertNotSuppressed(workspaceId, email, domain);
    const personas = body.icpId ? await this.activeIcpPersonas(access, body.icpId) : null;

    if (domain) {
      const company = await access.db.company.findFirst({
        where: { workspaceId, domain, deletedAt: null },
        select: { status: true },
      });
      if (company && company.status !== 'ACTIVE') {
        throw unprocessable(
          'COMPANY_EXCLUDED',
          'This company is excluded in your workspace. Include it again to add its contacts.',
          '/companyWebsite',
        );
      }
    }
    const person = { firstName: body.firstName ?? null, lastName: body.lastName ?? null };
    const emailNormalized = email ? normalizeEmail(email) : null;
    const existing = await findContact(access.db, workspaceId, null, emailNormalized, person);
    if (existing && emailNormalized) throw duplicate('contact', existing.id, '/email');

    const now = new Date();
    const contactId = await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      // Plan limit (PRD §8.3): serialised so two adds cannot both take the last slot.
      await this.entitlements.assertRoom(
        tx,
        workspaceId,
        'contactsStored',
        () => storedContacts(tx),
        'Delete contacts you no longer need, or upgrade, to add more.',
      );
      const sourceId = await this.manualSource(tx, access, body.lawfulBasis, now);
      const target: AdmissionTarget = {
        workspaceId,
        lawfulBasis: body.lawfulBasis,
        source: 'MANUAL',
        contactDataSourceId: sourceId,
        companyDataSourceId: sourceId,
        lead: body.icpId && personas ? { icpId: body.icpId, personas } : null,
        fillBlanks: false,
      };
      const companyId = domain
        ? await upsertCompany(tx, target, { domain, name: body.companyName ?? null }, now)
        : null;
      const outcome = await admitContact(
        tx,
        target,
        companyId,
        {
          email,
          ...person,
          title: body.title ?? null,
          seniority: null,
          department: null,
          linkedinUrl: body.linkedinUrl ?? null,
          country: body.country ?? null,
        },
        true,
        now,
      );
      const row = await findContact(tx, workspaceId, companyId, emailNormalized, person);
      if (outcome !== 'new' || !row) throw duplicate('contact', row?.id ?? null, '/email');
      await this.audit.record(
        {
          action: 'contact.created',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'contact',
          targetId: row.id,
          metadata: { source: 'MANUAL', lawfulBasis: body.lawfulBasis, icpId: body.icpId ?? null },
        },
        meta,
        tx,
      );
      return row.id;
    });
    if (email) this.emailSet(access, contactId);
    this.inputsChanged(access);
    return this.queries.contact(access, contactId);
  }

  /** DISC-06 AC1: edit contact fields. Each changed field is recorded as MANUAL and audited. */
  async updateContact(
    access: WorkspaceAccess,
    contactId: string,
    expectedVersion: number,
    body: UpdateContactRequest,
    meta: RequestMeta,
  ): Promise<ContactDetail> {
    const workspaceId = access.workspaceId;
    const current = await access.db.contact.findFirst({
      where: { id: contactId, workspaceId, deletedAt: null },
      select: {
        rowVersion: true,
        firstName: true,
        lastName: true,
        fullName: true,
        email: true,
        title: true,
        linkedinUrl: true,
        country: true,
        lawfulBasis: true,
        companyId: true,
      },
    });
    if (!current) throw notFound('Contact');
    if (current.rowVersion !== expectedVersion) throw staleVersion();

    const changes = diffFields(
      {
        firstName: current.firstName,
        lastName: current.lastName,
        email: current.email,
        title: current.title,
        linkedinUrl: current.linkedinUrl,
        country: current.country,
      },
      body,
    );
    if (
      changes.email &&
      current.email &&
      normalizeEmail(changes.email) === normalizeEmail(current.email)
    ) {
      delete changes.email;
    }
    const data: Prisma.ContactUpdateManyMutationInput = { ...changes };
    const fields: Record<string, string | null> = { ...changes };
    if (changes.email !== undefined) {
      // A new address would be verified by itself, which costs a credit (ADR-0071).
      if (access.support && access.settings.autoVerify)
        throw new DomainError(
          'PERMISSION_DENIED',
          'Support cannot change an email address while automatic verification is on: it would use a credit.',
        );
      const email = changes.email;
      if (email) {
        this.assertBusinessEmail(email);
        await this.assertNotSuppressed(workspaceId, email, null);
        const taken = await access.db.contact.findFirst({
          where: {
            workspaceId,
            emailNormalized: normalizeEmail(email),
            deletedAt: null,
            id: { not: contactId },
          },
          select: { id: true },
        });
        if (taken) throw duplicate('contact', taken.id, '/email');
      }
      data.emailNormalized = email ? normalizeEmail(email) : null;
      // A new address has not been verified (ENR-02) and was not found by a provider (ENR-01).
      data.emailStatus = 'UNVERIFIED';
      data.emailVerifiedAt = null;
      data.emailConfidence = null;
    }
    if (changes.firstName !== undefined || changes.lastName !== undefined) {
      const name = nextFullName(current, changes);
      if (name !== current.fullName) data.fullName = fields.fullName = name;
    }
    const changed = Object.keys(fields);
    if (changed.length === 0) return this.queries.contact(access, contactId);

    try {
      await access.db.$transaction(async (raw) => {
        const tx = raw as unknown as TenantClient;
        const updated = await tx.contact.updateMany({
          where: { id: contactId, workspaceId, rowVersion: expectedVersion, deletedAt: null },
          data: { ...data, rowVersion: { increment: 1 } },
        });
        if (updated.count === 0) throw staleVersion();
        const sourceId = await this.manualSource(tx, access, current.lawfulBasis, new Date());
        await replaceFieldProvenance(tx, workspaceId, sourceId, { contactId }, fields);
        await this.audit.record(
          {
            action: 'contact.updated',
            workspaceId,
            actorUserId: access.userId,
            targetType: 'contact',
            targetId: contactId,
            // Field names only, never values (SECURITY §10).
            metadata: { fields: changed.join(',') },
          },
          meta,
          tx,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw duplicate('contact', null, '/email');
      throw error;
    }
    if (changes.email) this.emailSet(access, contactId);
    this.inputsChanged(access);
    return this.queries.contact(access, contactId);
  }

  /** After commit: lead scores read contact and company fields (ADR-0052). */
  private inputsChanged(access: WorkspaceAccess): void {
    // A better score can start homepage research, which costs credits: never from Support.
    if (access.support && access.settings.autoResearch) return;
    const event: LeadInputsChangedEvent = {
      workspaceId: access.workspaceId,
      actorUserId: access.userId,
    };
    this.events.emit(LEAD_INPUTS_CHANGED, event);
  }

  /** After commit: auto-verify reacts to a new address (ENR-02 AC1, ADR-0050). */
  private emailSet(access: WorkspaceAccess, contactId: string): void {
    const event: ContactEmailSetEvent = {
      workspaceId: access.workspaceId,
      contactId,
      actorUserId: access.userId,
    };
    this.events.emit(CONTACT_EMAIL_SET, event);
  }

  /**
   * DISC-05 AC3: exclude / include / delete / restore up to 500 contacts. Delete and restore need
   * `contacts.delete` (Owners and Admins, ADR-0049).
   */
  async bulkContacts(
    access: WorkspaceAccess,
    body: BulkRequest,
    meta: RequestMeta,
  ): Promise<BulkResult> {
    this.assertBulkPermission(access, body.action, 'contacts');
    const workspaceId = access.workspaceId;
    const now = new Date();
    const tally = new BulkTally();
    const updated = await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const room = body.action === 'restore' ? await this.contactRoom(tx, workspaceId) : 0;
      const rows = await tx.contact.findMany({
        where: { workspaceId, id: { in: body.ids } },
        select: { id: true, status: true, deletedAt: true, emailNormalized: true, companyId: true },
      });
      const found = new Set(rows.map((r) => r.id));
      tally.skip(
        body.ids.filter((id) => !found.has(id)),
        'NOT_FOUND',
      );
      const active = rows.filter((r) => !r.deletedAt);
      const deleted = rows.filter((r) => r.deletedAt);
      let ids: string[] = [];
      let count = 0;
      switch (body.action) {
        case 'exclude':
        case 'include': {
          const from = body.action === 'exclude' ? 'ACTIVE' : 'DO_NOT_CONTACT';
          tally.skip(
            deleted.map((r) => r.id),
            'NOT_FOUND',
          );
          tally.skip(
            active.filter((r) => r.status !== from).map((r) => r.id),
            'ALREADY',
          );
          ids = active.filter((r) => r.status === from).map((r) => r.id);
          count = (
            await tx.contact.updateMany({
              where: { workspaceId, id: { in: ids }, deletedAt: null, status: from },
              data:
                body.action === 'exclude'
                  ? {
                      status: 'DO_NOT_CONTACT',
                      doNotContactReason: body.reason ?? null,
                      rowVersion: { increment: 1 },
                    }
                  : { status: 'ACTIVE', doNotContactReason: null, rowVersion: { increment: 1 } },
            })
          ).count;
          break;
        }
        case 'delete': {
          tally.skip(
            deleted.map((r) => r.id),
            'NOT_FOUND',
          );
          ids = active.map((r) => r.id);
          count = (
            await tx.contact.updateMany({
              where: { workspaceId, id: { in: ids }, deletedAt: null },
              data: { deletedAt: now, rowVersion: { increment: 1 } },
            })
          ).count;
          break;
        }
        case 'restore': {
          tally.skip(
            active.map((r) => r.id),
            'ALREADY',
          );
          const order = new Map(body.ids.map((id, i) => [id, i]));
          deleted.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
          ids = await this.restoreContacts(tx, workspaceId, deleted, now, tally, room);
          count = ids.length;
          break;
        }
      }
      await this.audit.record(
        {
          action: `contacts.bulk_${body.action}`,
          workspaceId,
          actorUserId: access.userId,
          targetType: 'contact',
          metadata: { count, ids: ids.join(','), skipped: tally.skipped.length },
        },
        meta,
        tx,
      );
      return count;
    }, TX_OPTIONS);
    return { action: body.action, updated, skipped: tally.skipped, contactsNotRestored: 0 };
  }

  // ---------------------------------------------------------------- companies

  async createCompany(
    access: WorkspaceAccess,
    body: CreateCompanyRequest,
    meta: RequestMeta,
  ): Promise<CompanyDetail> {
    const workspaceId = access.workspaceId;
    const domain = domainFromWebsite(body.website);
    if (!domain) {
      throw unprocessable(
        'INVALID_WEBSITE',
        'Enter a website or domain, for example acme.com.',
        '/website',
      );
    }
    await this.assertNotSuppressed(workspaceId, null, domain, '/website');
    const existing = await access.db.company.findFirst({
      where: { workspaceId, domain, deletedAt: null },
      select: { id: true },
    });
    if (existing) throw duplicate('company', existing.id, '/website');
    const now = new Date();
    try {
      const id = await access.db.$transaction(async (raw) => {
        const tx = raw as unknown as TenantClient;
        const values = {
          name: body.name,
          domain,
          websiteUrl: `https://${domain}`,
          industry: body.industry ?? null,
          employeeRange: body.employeeRange ?? null,
          hqCountry: body.hqCountry ?? null,
        };
        const company = await tx.company.create({
          data: { workspaceId, ...values },
          select: { id: true },
        });
        // Company facts are business data (legitimate interest).
        const sourceId = await this.manualSource(tx, access, 'LEGITIMATE_INTEREST', now);
        await replaceFieldProvenance(tx, workspaceId, sourceId, { companyId: company.id }, values);
        await this.audit.record(
          {
            action: 'company.created',
            workspaceId,
            actorUserId: access.userId,
            targetType: 'company',
            targetId: company.id,
            metadata: { source: 'MANUAL' },
          },
          meta,
          tx,
        );
        return company.id;
      });
      return await this.queries.company(access, id);
    } catch (error) {
      if (isUniqueViolation(error)) throw duplicate('company', null, '/website');
      throw error;
    }
  }

  async updateCompany(
    access: WorkspaceAccess,
    companyId: string,
    expectedVersion: number,
    body: UpdateCompanyRequest,
    meta: RequestMeta,
  ): Promise<CompanyDetail> {
    const workspaceId = access.workspaceId;
    const current = await access.db.company.findFirst({
      where: { id: companyId, workspaceId, deletedAt: null },
      select: {
        rowVersion: true,
        name: true,
        domain: true,
        websiteUrl: true,
        industry: true,
        employeeRange: true,
        hqCountry: true,
        description: true,
      },
    });
    if (!current) throw notFound('Company');
    if (current.rowVersion !== expectedVersion) throw staleVersion();

    const { rowVersion: _version, ...values } = current;
    const { website, ...rest } = body;
    const patch: Partial<Record<keyof typeof values, string | null>> = { ...rest };
    if (website !== undefined) {
      const domain = domainFromWebsite(website);
      if (!domain) {
        throw unprocessable(
          'INVALID_WEBSITE',
          'Enter a website or domain, for example acme.com.',
          '/website',
        );
      }
      if (domain !== current.domain) {
        await this.assertNotSuppressed(workspaceId, null, domain, '/website');
        const taken = await access.db.company.findFirst({
          where: { workspaceId, domain, deletedAt: null, id: { not: companyId } },
          select: { id: true },
        });
        if (taken) throw duplicate('company', taken.id, '/website');
        patch.domain = domain;
        patch.websiteUrl = `https://${domain}`;
      }
    }
    const changes = diffFields(values, patch);
    const changed = Object.keys(changes);
    if (changed.length === 0) return this.queries.company(access, companyId);

    try {
      await access.db.$transaction(async (raw) => {
        const tx = raw as unknown as TenantClient;
        const updated = await tx.company.updateMany({
          where: { id: companyId, workspaceId, rowVersion: expectedVersion, deletedAt: null },
          data: {
            ...(changes as Prisma.CompanyUpdateManyMutationInput),
            rowVersion: { increment: 1 },
          },
        });
        if (updated.count === 0) throw staleVersion();
        const sourceId = await this.manualSource(tx, access, 'LEGITIMATE_INTEREST', new Date());
        await replaceFieldProvenance(tx, workspaceId, sourceId, { companyId }, changes);
        await this.audit.record(
          {
            action: 'company.updated',
            workspaceId,
            actorUserId: access.userId,
            targetType: 'company',
            targetId: companyId,
            metadata: { fields: changed.join(',') },
          },
          meta,
          tx,
        );
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw duplicate('company', null, '/website');
      throw error;
    }
    this.inputsChanged(access);
    return this.queries.company(access, companyId);
  }

  /**
   * DISC-05 AC3 for companies. Deleting a company also deletes its active contacts (same time
   * stamp); restoring it restores them, except contacts whose email is now taken.
   */
  async bulkCompanies(
    access: WorkspaceAccess,
    body: BulkRequest,
    meta: RequestMeta,
  ): Promise<BulkResult> {
    this.assertBulkPermission(access, body.action, 'companies');
    const workspaceId = access.workspaceId;
    const now = new Date();
    const tally = new BulkTally();
    let contactsNotRestored = 0;
    const updated = await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const room = body.action === 'restore' ? await this.contactRoom(tx, workspaceId) : 0;
      const rows = await tx.company.findMany({
        where: { workspaceId, id: { in: body.ids } },
        select: { id: true, status: true, deletedAt: true, domain: true },
      });
      const found = new Set(rows.map((r) => r.id));
      tally.skip(
        body.ids.filter((id) => !found.has(id)),
        'NOT_FOUND',
      );
      const active = rows.filter((r) => !r.deletedAt);
      const deleted = rows.filter((r) => r.deletedAt);
      let ids: string[] = [];
      let contactsAffected = 0;
      switch (body.action) {
        case 'exclude':
        case 'include': {
          tally.skip(
            deleted.map((r) => r.id),
            'NOT_FOUND',
          );
          const eligible = (r: (typeof rows)[number]) =>
            body.action === 'exclude' ? r.status === 'ACTIVE' : r.status !== 'ACTIVE';
          tally.skip(
            active.filter((r) => !eligible(r)).map((r) => r.id),
            'ALREADY',
          );
          ids = active.filter(eligible).map((r) => r.id);
          await tx.company.updateMany({
            where: { workspaceId, id: { in: ids }, deletedAt: null },
            data:
              body.action === 'exclude'
                ? {
                    status: 'EXCLUDED',
                    excludedReason: body.reason ?? null,
                    rowVersion: { increment: 1 },
                  }
                : { status: 'ACTIVE', excludedReason: null, rowVersion: { increment: 1 } },
          });
          break;
        }
        case 'delete': {
          tally.skip(
            deleted.map((r) => r.id),
            'NOT_FOUND',
          );
          ids = active.map((r) => r.id);
          await tx.company.updateMany({
            where: { workspaceId, id: { in: ids }, deletedAt: null },
            data: { deletedAt: now, rowVersion: { increment: 1 } },
          });
          contactsAffected = (
            await tx.contact.updateMany({
              where: { workspaceId, companyId: { in: ids }, deletedAt: null },
              data: { deletedAt: now, rowVersion: { increment: 1 } },
            })
          ).count;
          break;
        }
        case 'restore': {
          tally.skip(
            active.map((r) => r.id),
            'ALREADY',
          );
          const result = await this.restoreCompanies(tx, workspaceId, deleted, now, tally, room);
          ids = result.ids;
          contactsAffected = result.contacts;
          contactsNotRestored = result.notRestored;
          break;
        }
      }
      await this.audit.record(
        {
          action: `companies.bulk_${body.action}`,
          workspaceId,
          actorUserId: access.userId,
          targetType: 'company',
          metadata: {
            count: ids.length,
            ids: ids.join(','),
            contacts: contactsAffected,
            skipped: tally.skipped.length,
          },
        },
        meta,
        tx,
      );
      return ids.length;
    }, TX_OPTIONS);
    return { action: body.action, updated, skipped: tally.skipped, contactsNotRestored };
  }

  // ---------------------------------------------------------------- helpers

  /** How many contacts may come back (PRD §8.3), under the limit's lock for the rest of `tx`. */
  private async contactRoom(tx: TenantClient, workspaceId: string): Promise<number> {
    const room = await this.entitlements.room(tx, workspaceId, 'contactsStored', () =>
      storedContacts(tx),
    );
    return room.left;
  }

  private assertBulkPermission(
    access: WorkspaceAccess,
    action: BulkRequest['action'],
    what: 'contacts' | 'companies',
  ): void {
    if ((action === 'delete' || action === 'restore') && !access.can('contacts.delete')) {
      throw new DomainError(
        'PERMISSION_DENIED',
        `Only Owners and Admins can delete or restore ${what}.`,
      );
    }
  }

  private assertBusinessEmail(email: string): void {
    if (!isValidEmail(email)) {
      throw unprocessable('INVALID_EMAIL', 'Enter a valid business email address.', '/email');
    }
    if (isWebmailDomain(emailDomainOf(email))) {
      throw unprocessable(
        'WEBMAIL',
        'Use a business email address. Personal addresses (Gmail, Outlook and similar) are not stored.',
        '/email',
      );
    }
  }

  /** CMP-01: never add or point a record at a suppressed address or domain. */
  private async assertNotSuppressed(
    workspaceId: string,
    email: string | null,
    domain: string | null,
    domainPointer = '/companyWebsite',
  ): Promise<void> {
    if (!email && !domain) return;
    const hit = await this.suppression.check(workspaceId, {
      emails: email ? [email] : [],
      domains: domain ? [domain] : [],
    });
    if (email && hit.emails.has(email)) {
      throw unprocessable(
        'SUPPRESSED',
        'This address is on your suppression list, so it cannot be added.',
        '/email',
      );
    }
    if (hit.domains.size > 0) {
      throw unprocessable(
        'SUPPRESSED',
        'This domain is on your suppression list, so it cannot be added.',
        domainPointer,
      );
    }
  }

  private async activeIcpPersonas(access: WorkspaceAccess, icpId: string): Promise<PersonaRef[]> {
    const icp = await access.db.icp.findFirst({
      where: { id: icpId, workspaceId: access.workspaceId, deletedAt: null },
      select: {
        status: true,
        targetSegments: {
          select: { id: true, titleKeywords: true, seniorities: true, departments: true },
          orderBy: { priority: 'asc' },
        },
      },
    });
    if (!icp) throw notFound('ICP');
    if (icp.status !== 'ACTIVE') {
      throw new DomainError('ILLEGAL_STATE_TRANSITION', 'Choose an active ICP.', {
        extensions: { reason: 'ICP_NOT_ACTIVE' },
      });
    }
    return icp.targetSegments.map((s) => ({
      id: s.id,
      titleKeywords: s.titleKeywords,
      seniorities: s.seniorities.filter((x) => x !== 'UNKNOWN'),
      departments: s.departments as PersonaRef['departments'],
    }));
  }

  /** One `data_sources` row (MANUAL) per add or edit, with the acting user (ADR-0011). */
  private async manualSource(
    tx: TenantClient,
    access: WorkspaceAccess,
    lawfulBasis: LawfulBasis,
    now: Date,
  ): Promise<string> {
    const row = await tx.dataSource.create({
      data: {
        workspaceId: access.workspaceId,
        type: 'MANUAL',
        provider: 'manual',
        lawfulBasis,
        retrievedAt: now,
        actorUserId: access.userId,
      },
      select: { id: true },
    });
    return row.id;
  }

  /**
   * Restores deleted contacts within 30 days, unless their email now belongs to an active
   * contact. A contact whose company was deleted is re-attached to an active company with the
   * same domain, else its company is restored too. At the plan's contact limit only what fits
   * comes back (`room`, owner decision 2026-12-30); the rest stay restorable.
   */
  private async restoreContacts(
    tx: TenantClient,
    workspaceId: string,
    deleted: ReadonlyArray<{
      id: string;
      deletedAt: Date | null;
      emailNormalized: string | null;
      companyId: string | null;
    }>,
    now: Date,
    tally: BulkTally,
    room: number,
  ): Promise<string[]> {
    const cutoff = restoreCutoff(now);
    const fresh = deleted.filter((r) => r.deletedAt && r.deletedAt >= cutoff);
    tally.skip(
      deleted.filter((r) => !fresh.includes(r)).map((r) => r.id),
      'RESTORE_EXPIRED',
    );
    const emails = fresh.flatMap((r) => (r.emailNormalized ? [r.emailNormalized] : []));
    const taken = new Set(
      emails.length
        ? (
            await tx.contact.findMany({
              where: { workspaceId, emailNormalized: { in: emails }, deletedAt: null },
              select: { emailNormalized: true },
            })
          ).map((c) => c.emailNormalized)
        : [],
    );
    // Suppressed since the delete (address or company domain): stays deleted (Gate 2 F4).
    const domains = await tx.company.findMany({
      where: {
        workspaceId,
        id: { in: [...new Set(fresh.flatMap((r) => (r.companyId ? [r.companyId] : [])))] },
      },
      select: { id: true, domain: true },
    });
    const domainOf = new Map(domains.map((c) => [c.id, c.domain]));
    const hit = await this.suppression.check(workspaceId, {
      emails,
      domains: domains.map((c) => c.domain),
    });
    const restore: typeof fresh = [];
    for (const row of fresh) {
      const domain = row.companyId ? domainOf.get(row.companyId) : undefined;
      if (
        (row.emailNormalized && hit.emails.has(row.emailNormalized)) ||
        (domain && hit.domains.has(normalizeDomain(domain)))
      ) {
        tally.skip([row.id], 'SUPPRESSED');
        continue;
      }
      if (row.emailNormalized && taken.has(row.emailNormalized)) {
        tally.skip([row.id], 'EMAIL_TAKEN');
        continue;
      }
      if (restore.length >= room) {
        tally.skip([row.id], 'CONTACT_LIMIT');
        continue;
      }
      if (row.emailNormalized) taken.add(row.emailNormalized); // two deleted copies: restore one
      restore.push(row);
    }
    if (restore.length === 0) return [];

    // Companies deleted meanwhile: re-attach or restore.
    const companyIds = [...new Set(restore.flatMap((r) => (r.companyId ? [r.companyId] : [])))];
    const deletedCompanies = companyIds.length
      ? await tx.company.findMany({
          where: { workspaceId, id: { in: companyIds }, deletedAt: { not: null } },
          select: { id: true, domain: true },
        })
      : [];
    const moveTo = new Map<string, string>();
    for (const company of deletedCompanies) {
      const replacement = await tx.company.findFirst({
        where: { workspaceId, domain: company.domain, deletedAt: null },
        select: { id: true },
      });
      if (replacement) moveTo.set(company.id, replacement.id);
      else {
        await tx.company.updateMany({
          where: { workspaceId, id: company.id },
          data: { deletedAt: null, rowVersion: { increment: 1 } },
        });
      }
    }
    const ids = restore.map((r) => r.id);
    await tx.contact.updateMany({
      where: { workspaceId, id: { in: ids }, deletedAt: { not: null } },
      data: { deletedAt: null, rowVersion: { increment: 1 } },
    });
    for (const [from, to] of moveTo) {
      await tx.contact.updateMany({
        where: { workspaceId, id: { in: ids }, companyId: from },
        data: { companyId: to },
      });
    }
    return ids;
  }

  private async restoreCompanies(
    tx: TenantClient,
    workspaceId: string,
    deleted: ReadonlyArray<{ id: string; deletedAt: Date | null; domain: string }>,
    now: Date,
    tally: BulkTally,
    room: number,
  ): Promise<{ ids: string[]; contacts: number; notRestored: number }> {
    const cutoff = restoreCutoff(now);
    const fresh = deleted.filter((r) => r.deletedAt && r.deletedAt >= cutoff);
    tally.skip(
      deleted.filter((r) => !fresh.includes(r)).map((r) => r.id),
      'RESTORE_EXPIRED',
    );
    const takenDomains = new Set(
      fresh.length
        ? (
            await tx.company.findMany({
              where: { workspaceId, domain: { in: fresh.map((r) => r.domain) }, deletedAt: null },
              select: { domain: true },
            })
          ).map((c) => c.domain)
        : [],
    );
    const ids: string[] = [];
    let contacts = 0;
    let notRestored = 0;
    for (const company of fresh) {
      if (takenDomains.has(company.domain)) {
        tally.skip([company.id], 'DOMAIN_TAKEN');
        continue;
      }
      takenDomains.add(company.domain);
      await tx.company.updateMany({
        where: { workspaceId, id: company.id, deletedAt: { not: null } },
        data: { deletedAt: null, rowVersion: { increment: 1 } },
      });
      ids.push(company.id);
      // The contacts deleted together with the company (same time stamp).
      const withIt = await tx.contact.findMany({
        where: { workspaceId, companyId: company.id, deletedAt: company.deletedAt },
        select: { id: true, emailNormalized: true },
        orderBy: { id: 'asc' },
      });
      const emails = withIt.flatMap((c) => (c.emailNormalized ? [c.emailNormalized] : []));
      const taken = new Set(
        emails.length
          ? (
              await tx.contact.findMany({
                where: { workspaceId, emailNormalized: { in: emails }, deletedAt: null },
                select: { emailNormalized: true },
              })
            ).map((c) => c.emailNormalized)
          : [],
      );
      const eligible = withIt.filter((c) => !c.emailNormalized || !taken.has(c.emailNormalized));
      const back = eligible.slice(0, Math.max(0, room - contacts));
      notRestored += eligible.length - back.length;
      if (back.length > 0) {
        contacts += (
          await tx.contact.updateMany({
            where: { workspaceId, id: { in: back.map((c) => c.id) } },
            data: { deletedAt: null, rowVersion: { increment: 1 } },
          })
        ).count;
      }
    }
    return { ids, contacts, notRestored };
  }
}
