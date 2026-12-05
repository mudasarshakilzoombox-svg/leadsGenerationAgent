import { createHash } from 'node:crypto';
import type { Department, Seniority } from '@lga/contracts';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import { normalizeEmail } from '../../identity/domain/index.js';
import { fullName, matchPersona, nameKey, type PersonaRef } from '../domain/index.js';

// Shared admission of companies and contacts (ADR-0047, ADR-0048), used by discovery and CSV
// import inside their own transactions: company upsert by domain, existing-contact match (email,
// else name at the same company; DISC-03 AC2), contact insert with lawful basis and source, the
// optional lead, and field provenance for every value we store. Suppression, exclusions and the
// plan limit are the caller's checks (before calling).

export interface AdmissionPerson {
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  /** Defaults to first + last name. */
  fullName?: string | null;
  title: string | null;
  seniority: Seniority | null;
  department: Department | null;
  linkedinUrl: string | null;
  /** ISO 3166-1 alpha-2. */
  country?: string | null;
}

export interface AdmissionTarget {
  workspaceId: string;
  lawfulBasis: 'LEGITIMATE_INTEREST' | 'CONSENT' | 'CUSTOMER_PROVIDED';
  source: 'DISCOVERY' | 'IMPORT' | 'MANUAL';
  /** `data_sources` row for contact fields (null: no provenance rows). */
  contactDataSourceId: string | null;
  /** `data_sources` row for company fields. */
  companyDataSourceId: string | null;
  /** Also create a lead for this ICP (DISC-03; DISC-04 when an ICP is chosen). */
  lead: {
    icpId: string;
    personas: readonly PersonaRef[];
    discoveryRunId?: string;
    importBatchId?: string;
  } | null;
  /**
   * CSV import: a matched contact gets its blank fields filled ("updated"); values are never
   * overwritten. Discovery leaves matched contacts as they are.
   */
  fillBlanks: boolean;
}

/** new = contact created · updated = blank fields filled · duplicate = nothing to add · limit = would create past the plan limit. */
export type AdmissionOutcome = 'new' | 'updated' | 'duplicate' | 'limit';

export const valueHash = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(createHash('sha256').update(value, 'utf8').digest());

/** The company by domain, created if new (with provenance). Returns its id. */
export async function upsertCompany(
  tx: TenantClient,
  target: AdmissionTarget,
  company: { domain: string; name: string | null },
  now = new Date(),
): Promise<string> {
  const { workspaceId } = target;
  const domain = company.domain;
  const name = company.name?.trim() || domain;
  const websiteUrl = `https://${domain}`;
  // ON CONFLICT DO NOTHING against the partial unique on active rows.
  const created = await tx.company.createManyAndReturn({
    data: [{ workspaceId, name, domain, websiteUrl }],
    skipDuplicates: true,
    select: { id: true },
  });
  if (created[0]) {
    const source = target.companyDataSourceId ?? target.contactDataSourceId;
    if (source) {
      await tx.fieldProvenance.createMany({
        data: (
          [
            ['name', name],
            ['domain', domain],
            ['websiteUrl', websiteUrl],
          ] as const
        ).map(([field, value]) => ({
          workspaceId,
          dataSourceId: source,
          companyId: created[0]!.id,
          field,
          valueHash: valueHash(value),
          observedAt: now,
        })),
        skipDuplicates: true,
      });
    }
    return created[0].id;
  }
  const existing = await tx.company.findFirstOrThrow({
    where: { workspaceId, domain, deletedAt: null },
    select: { id: true },
  });
  return existing.id;
}

const FILLABLE = ['firstName', 'lastName', 'fullName', 'title', 'linkedinUrl', 'country'] as const;
type Fillable = (typeof FILLABLE)[number];

interface ExistingContact {
  id: string;
  /** ACTIVE or DO_NOT_CONTACT: only an ACTIVE contact gets a new lead (Gate 2 F2). */
  status: string;
  companyId: string | null;
  firstName: string | null;
  lastName: string | null;
  fullName: string | null;
  title: string | null;
  linkedinUrl: string | null;
  country: string | null;
}

const existingSelect = {
  id: true,
  status: true,
  companyId: true,
  firstName: true,
  lastName: true,
  fullName: true,
  title: true,
  linkedinUrl: true,
  country: true,
} as const;

/** DISC-03 AC2: the same contact by email, else by name at the same company. */
export async function findContact(
  tx: TenantClient,
  workspaceId: string,
  companyId: string | null,
  emailNormalized: string | null,
  person: Pick<AdmissionPerson, 'firstName' | 'lastName'>,
): Promise<ExistingContact | null> {
  if (emailNormalized) {
    const byEmail = await tx.contact.findFirst({
      where: { workspaceId, emailNormalized, deletedAt: null },
      select: existingSelect,
    });
    if (byEmail) return byEmail;
  }
  if (!nameKey(person.firstName, person.lastName)) return null;
  return tx.contact.findFirst({
    where: {
      workspaceId,
      companyId,
      deletedAt: null,
      firstName: { equals: person.firstName!.trim(), mode: 'insensitive' },
      lastName: { equals: person.lastName!.trim(), mode: 'insensitive' },
    },
    select: existingSelect,
  });
}

async function ensureLead(
  tx: TenantClient,
  target: AdmissionTarget,
  contactId: string,
  segmentId: string | null,
): Promise<void> {
  if (!target.lead) return;
  await tx.lead.createMany({
    data: [
      {
        workspaceId: target.workspaceId,
        contactId,
        icpId: target.lead.icpId,
        segmentId,
        discoveryRunId: target.lead.discoveryRunId ?? null,
        importBatchId: target.lead.importBatchId ?? null,
      },
    ],
    skipDuplicates: true,
  });
}

async function provenance(
  tx: TenantClient,
  target: AdmissionTarget,
  contactId: string,
  fields: Array<[string, string]>,
  now: Date,
): Promise<void> {
  if (!target.contactDataSourceId || fields.length === 0) return;
  await tx.fieldProvenance.createMany({
    data: fields.map(([field, value]) => ({
      workspaceId: target.workspaceId,
      dataSourceId: target.contactDataSourceId!,
      contactId,
      field,
      valueHash: valueHash(value),
      observedAt: now,
    })),
    skipDuplicates: true,
  });
}

/**
 * Admits one person. `canCreate` is false once the plan's stored-contact limit is reached: matches
 * are still handled, but a new contact returns `limit`.
 */
export async function admitContact(
  tx: TenantClient,
  target: AdmissionTarget,
  companyId: string | null,
  person: AdmissionPerson,
  canCreate: boolean,
  now = new Date(),
): Promise<AdmissionOutcome> {
  const { workspaceId } = target;
  const emailNormalized = person.email ? normalizeEmail(person.email) : null;
  const segmentId = target.lead ? matchPersona(person, target.lead.personas) : null;
  const values: Record<Fillable, string | null> = {
    firstName: person.firstName,
    lastName: person.lastName,
    fullName: person.fullName ?? fullName(person.firstName, person.lastName),
    title: person.title,
    linkedinUrl: person.linkedinUrl,
    country: person.country ?? null,
  };

  const match = await findContact(tx, workspaceId, companyId, emailNormalized, person);
  if (match) {
    let outcome: AdmissionOutcome = 'duplicate';
    if (target.fillBlanks) {
      const patch: Partial<Record<Fillable | 'companyId', string>> = {};
      for (const field of FILLABLE) {
        const incoming = values[field];
        if (incoming && !match[field]) patch[field] = incoming;
      }
      if (companyId && !match.companyId) patch.companyId = companyId;
      if (Object.keys(patch).length > 0) {
        await tx.contact.updateMany({ where: { id: match.id, workspaceId }, data: patch });
        await provenance(
          tx,
          target,
          match.id,
          FILLABLE.flatMap((f) => (patch[f] ? [[f, patch[f]] as [string, string]] : [])),
          now,
        );
        outcome = 'updated';
      }
    }
    if (match.status === 'ACTIVE') await ensureLead(tx, target, match.id, segmentId);
    return outcome;
  }
  if (!canCreate) return 'limit';

  const stored = {
    ...values,
    seniority: person.seniority ?? ('UNKNOWN' as const),
    department: person.department,
    email: person.email,
  };
  const created = await tx.contact.createManyAndReturn({
    data: [
      {
        workspaceId,
        companyId,
        ...stored,
        emailNormalized,
        emailStatus: 'UNVERIFIED',
        lawfulBasis: target.lawfulBasis,
        source: target.source,
      },
    ],
    skipDuplicates: true,
    select: { id: true },
  });
  const row = created[0];
  if (!row) {
    // Added concurrently (another run or import): treat as a duplicate.
    const again = await findContact(tx, workspaceId, companyId, emailNormalized, person);
    if (again) await ensureLead(tx, target, again.id, segmentId);
    return 'duplicate';
  }
  await ensureLead(tx, target, row.id, segmentId);
  // ADR-0011 / Gate 2: provenance for every value stored (not derived ones, not UNKNOWN).
  await provenance(
    tx,
    target,
    row.id,
    Object.entries(stored).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' &&
        entry[1] !== '' &&
        !(entry[0] === 'seniority' && entry[1] === 'UNKNOWN'),
    ),
    now,
  );
  return 'new';
}

// ------------------------------------------------------------------ batched (CSV import)

export interface BatchItem {
  person: AdmissionPerson;
  company: { domain: string; name: string | null } | null;
}

const lower = (v: string | null | undefined) => v?.normalize('NFKC').trim().toLowerCase() ?? '';
const nameAt = (first: string | null, last: string | null, companyId: string | null) =>
  nameKey(first, last) ? `${lower(first)} ${lower(last)}|${companyId ?? ''}` : null;

/**
 * Admits many people at once with a handful of queries (ADR-0048: a 10,000-row CSV in a few
 * minutes): companies by domain (one lookup, one insert), existing contacts by email and by name
 * at the same company (one lookup each), new contacts (one insert), fills (one update per
 * contact), provenance and leads (one insert each). Same rules as `admitContact`; duplicates
 * inside the batch match each other. Outcomes are returned in input order.
 */
export async function admitBatch(
  tx: TenantClient,
  target: AdmissionTarget,
  items: readonly BatchItem[],
  capacity: number,
  now = new Date(),
): Promise<AdmissionOutcome[]> {
  const { workspaceId } = target;

  // 1. Companies by domain.
  const domains = [...new Set(items.flatMap((i) => (i.company ? [i.company.domain] : [])))];
  const companyIds = new Map<string, string>();
  if (domains.length > 0) {
    const existing = await tx.company.findMany({
      where: { workspaceId, domain: { in: domains }, deletedAt: null },
      select: { id: true, domain: true },
    });
    for (const c of existing) companyIds.set(c.domain, c.id);
    const missing = domains.filter((d) => !companyIds.has(d));
    if (missing.length > 0) {
      const names = new Map(
        items.flatMap((i) => (i.company ? [[i.company.domain, i.company.name] as const] : [])),
      );
      const rows = missing.map((domain) => ({
        workspaceId,
        domain,
        name: names.get(domain)?.trim() || domain,
        websiteUrl: `https://${domain}`,
      }));
      const created = await tx.company.createManyAndReturn({
        data: rows,
        skipDuplicates: true,
        select: { id: true, domain: true, name: true, websiteUrl: true },
      });
      for (const c of created) companyIds.set(c.domain, c.id);
      const source = target.companyDataSourceId ?? target.contactDataSourceId;
      if (source && created.length > 0) {
        await tx.fieldProvenance.createMany({
          data: created.flatMap((c) =>
            (
              [
                ['name', c.name],
                ['domain', c.domain],
                ['websiteUrl', c.websiteUrl ?? `https://${c.domain}`],
              ] as const
            ).map(([field, value]) => ({
              workspaceId,
              dataSourceId: source,
              companyId: c.id,
              field,
              valueHash: valueHash(value),
              observedAt: now,
            })),
          ),
          skipDuplicates: true,
        });
      }
      const late = domains.filter((d) => !companyIds.has(d));
      if (late.length > 0) {
        // Created concurrently by another run or import.
        for (const c of await tx.company.findMany({
          where: { workspaceId, domain: { in: late }, deletedAt: null },
          select: { id: true, domain: true },
        })) {
          companyIds.set(c.domain, c.id);
        }
      }
    }
  }
  const companyOf = (i: BatchItem) =>
    i.company ? (companyIds.get(i.company.domain) ?? null) : null;

  // 2. Existing contacts: by email, else by name at the same company.
  const emailOf = (i: BatchItem) => (i.person.email ? normalizeEmail(i.person.email) : null);
  const emails = [...new Set(items.flatMap((i) => (emailOf(i) ? [emailOf(i)!] : [])))];
  const select = { ...existingSelect, emailNormalized: true } as const;
  const byEmail = new Map<string, ExistingContact>();
  if (emails.length > 0) {
    for (const c of await tx.contact.findMany({
      where: { workspaceId, emailNormalized: { in: emails }, deletedAt: null },
      select,
    })) {
      if (c.emailNormalized) byEmail.set(c.emailNormalized, c);
    }
  }
  const nameCandidates = items.filter((i) => {
    const e = emailOf(i);
    return !(e && byEmail.has(e)) && nameKey(i.person.firstName, i.person.lastName);
  });
  const byName = new Map<string, ExistingContact>();
  if (nameCandidates.length > 0) {
    const found = await tx.contact.findMany({
      where: {
        workspaceId,
        deletedAt: null,
        OR: nameCandidates.map((i) => ({
          companyId: companyOf(i),
          firstName: { equals: i.person.firstName!.trim(), mode: 'insensitive' as const },
          lastName: { equals: i.person.lastName!.trim(), mode: 'insensitive' as const },
        })),
      },
      select,
    });
    for (const c of found) {
      const key = nameAt(c.firstName, c.lastName, c.companyId);
      if (key && !byName.has(key)) byName.set(key, c);
    }
  }

  // 3. Decide, in file order (later duplicates in the batch match earlier rows).
  type Plan =
    | {
        kind: 'match';
        contact: ExistingContact;
        fills: Partial<Record<Fillable | 'companyId', string>>;
      }
    | { kind: 'create'; slot: number }
    | { kind: 'same'; slot: number }
    | { kind: 'limit' };
  const plans: Plan[] = [];
  const creates: Array<{ item: BatchItem; companyId: string | null; email: string | null }> = [];
  const pendingByEmail = new Map<string, number>();
  const pendingByName = new Map<string, number>();
  const patches = new Map<string, Partial<Record<Fillable | 'companyId', string>>>();
  for (const item of items) {
    const p = item.person;
    const companyId = companyOf(item);
    const email = emailOf(item);
    const nk = nameAt(p.firstName, p.lastName, companyId);
    const existing = (email ? byEmail.get(email) : undefined) ?? (nk ? byName.get(nk) : undefined);
    if (existing) {
      const patch = patches.get(existing.id) ?? {};
      const fills: Partial<Record<Fillable | 'companyId', string>> = {};
      if (target.fillBlanks) {
        const incoming: Record<Fillable, string | null> = {
          firstName: p.firstName,
          lastName: p.lastName,
          fullName: p.fullName ?? null,
          title: p.title,
          linkedinUrl: p.linkedinUrl,
          country: p.country ?? null,
        };
        for (const field of FILLABLE) {
          const value = incoming[field];
          if (value && !existing[field] && !patch[field]) fills[field] = patch[field] = value;
        }
        if (companyId && !existing.companyId && !patch.companyId)
          fills.companyId = patch.companyId = companyId;
      }
      patches.set(existing.id, patch);
      plans.push({ kind: 'match', contact: existing, fills });
      continue;
    }
    const pending =
      (email ? pendingByEmail.get(email) : undefined) ?? (nk ? pendingByName.get(nk) : undefined);
    if (pending !== undefined) {
      plans.push({ kind: 'same', slot: pending });
      continue;
    }
    if (creates.length >= capacity) {
      plans.push({ kind: 'limit' });
      continue;
    }
    const slot = creates.length;
    creates.push({ item, companyId, email });
    if (email) pendingByEmail.set(email, slot);
    if (nk) pendingByName.set(nk, slot);
    plans.push({ kind: 'create', slot });
  }

  // 4. New contacts in one insert; map ids back by email, else by name at the company.
  const storedOf = (c: (typeof creates)[number]) => ({
    firstName: c.item.person.firstName,
    lastName: c.item.person.lastName,
    fullName: c.item.person.fullName ?? fullName(c.item.person.firstName, c.item.person.lastName),
    title: c.item.person.title,
    linkedinUrl: c.item.person.linkedinUrl,
    country: c.item.person.country ?? null,
    seniority: c.item.person.seniority ?? ('UNKNOWN' as const),
    department: c.item.person.department,
    email: c.item.person.email,
  });
  const createdIds: Array<string | null> = creates.map(() => null);
  if (creates.length > 0) {
    const inserted = await tx.contact.createManyAndReturn({
      data: creates.map((c) => ({
        workspaceId,
        companyId: c.companyId,
        ...storedOf(c),
        emailNormalized: c.email,
        emailStatus: 'UNVERIFIED' as const,
        lawfulBasis: target.lawfulBasis,
        source: target.source,
      })),
      skipDuplicates: true,
      select: { id: true, emailNormalized: true, firstName: true, lastName: true, companyId: true },
    });
    const insertedByEmail = new Map(
      inserted.flatMap((r) => (r.emailNormalized ? [[r.emailNormalized, r.id] as const] : [])),
    );
    const insertedByName = new Map(
      inserted.flatMap((r) => {
        const k = r.emailNormalized ? null : nameAt(r.firstName, r.lastName, r.companyId);
        return k ? [[k, r.id] as const] : [];
      }),
    );
    creates.forEach((c, slot) => {
      createdIds[slot] = c.email
        ? (insertedByEmail.get(c.email) ?? null)
        : (insertedByName.get(
            nameAt(c.item.person.firstName, c.item.person.lastName, c.companyId) ?? '',
          ) ?? null);
    });
  }

  // 5. Fills (rare): one update per matched contact.
  for (const [contactId, patch] of patches) {
    if (Object.keys(patch).length > 0) {
      await tx.contact.updateMany({ where: { id: contactId, workspaceId }, data: patch });
    }
  }

  // 6. Provenance and leads, one insert each.
  const provenanceRows: Array<{ contactId: string; field: string; value: string }> = [];
  const leadRows: Array<{ contactId: string; segmentId: string | null }> = [];
  const outcomes: AdmissionOutcome[] = plans.map((plan, index) => {
    const person = items[index]!.person;
    const segmentId = target.lead ? matchPersona(person, target.lead.personas) : null;
    if (plan.kind === 'limit') return 'limit';
    if (plan.kind === 'match') {
      for (const [field, value] of Object.entries(plan.fills)) {
        if (field !== 'companyId' && value)
          provenanceRows.push({ contactId: plan.contact.id, field, value });
      }
      // A contact excluded or marked do not contact keeps its data but gets no new lead (F2).
      if (plan.contact.status === 'ACTIVE')
        leadRows.push({ contactId: plan.contact.id, segmentId });
      return Object.keys(plan.fills).length > 0 ? 'updated' : 'duplicate';
    }
    const id = createdIds[plan.slot];
    if (!id) return 'duplicate'; // inserted concurrently elsewhere
    leadRows.push({ contactId: id, segmentId });
    if (plan.kind === 'same') return 'duplicate';
    for (const [field, value] of Object.entries(storedOf(creates[plan.slot]!))) {
      if (
        typeof value === 'string' &&
        value !== '' &&
        !(field === 'seniority' && value === 'UNKNOWN')
      ) {
        provenanceRows.push({ contactId: id, field, value });
      }
    }
    return 'new';
  });
  if (target.contactDataSourceId && provenanceRows.length > 0) {
    await tx.fieldProvenance.createMany({
      data: provenanceRows.map((r) => ({
        workspaceId,
        dataSourceId: target.contactDataSourceId!,
        contactId: r.contactId,
        field: r.field,
        valueHash: valueHash(r.value),
        observedAt: now,
      })),
      skipDuplicates: true,
    });
  }
  if (target.lead && leadRows.length > 0) {
    const lead = target.lead;
    await tx.lead.createMany({
      data: leadRows.map((r) => ({
        workspaceId,
        contactId: r.contactId,
        icpId: lead.icpId,
        segmentId: r.segmentId,
        discoveryRunId: lead.discoveryRunId ?? null,
        importBatchId: lead.importBatchId ?? null,
      })),
      skipDuplicates: true,
    });
  }
  return outcomes;
}
