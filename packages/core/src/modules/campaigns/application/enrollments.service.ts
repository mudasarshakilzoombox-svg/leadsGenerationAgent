import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  MAX_ENROLLMENT_SOURCE,
  type EnrollmentPreview,
  type EnrollmentResult,
  type EnrollmentSkipReason,
  type EnrollmentSource,
  type RemoveEnrollmentsRequest,
  type StopEnrollmentsRequest,
  type StopEnrollmentsResult,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import {
  LEAD_INPUTS_CHANGED,
  type LeadInputsChangedEvent,
} from '../../../platform/events/domain-events.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import {
  evaluateCountryPolicy,
  normalizeDomain,
  SuppressionChecker,
  workspaceCountryPolicy,
} from '../../compliance/index.js';
import {
  activeIcpPersonas,
  createLeadsForIcp,
  type LeadCandidate,
  type PersonaRef,
} from '../../prospecting/index.js';
import {
  enrollmentSkipReason,
  LIVE_RECIPIENT_STATUSES,
  needsReapprovalOnChange,
  tallySkips,
} from '../domain/index.js';
import {
  assertEditable,
  endEnrollments,
  loadCampaign,
  returnToDraftOnConfigChange,
  type CampaignHead,
} from './campaign-guards.js';

const BATCH = 500;

type Skips = Partial<Record<EnrollmentSkipReason, number>>;

/** The campaign's ICP lineage and the ICP that new leads are created for (its active version). */
type LeadTarget = {
  lineageId: string;
  activeIcpId: string | null;
  personas: PersonaRef[] | null;
};

type Evaluated = {
  contactId: string;
  reason: EnrollmentSkipReason | null;
  leadId: string | null;
  /** Set when the contact is eligible but has no lead for the ICP yet. */
  newLead: LeadCandidate | null;
};

const contactSelect = (lineageId: string) =>
  ({
    id: true,
    deletedAt: true,
    status: true,
    email: true,
    emailStatus: true,
    verificationRequestedAt: true,
    country: true,
    lawfulBasis: true,
    title: true,
    seniority: true,
    department: true,
    company: { select: { domain: true, status: true } },
    leads: {
      where: { icp: { lineageId } },
      select: { id: true, icpId: true, stage: true },
      orderBy: { createdAt: 'desc' },
    },
  }) satisfies Prisma.ContactSelect;

function addSkips(into: Skips, more: Skips): void {
  for (const [k, v] of Object.entries(more) as Array<[EnrollmentSkipReason, number]>) {
    into[k] = (into[k] ?? 0) + v;
  }
}

/**
 * CAM-02 enrollment (ADR-0057): leads from a list, the campaign ICP's tiers, or picked contacts.
 * Each contact is checked against the rules (suppression, email status, disqualification,
 * country policy, one live sequence); skipped contacts get no row and are counted by reason.
 */
@Injectable()
export class EnrollmentsService {
  constructor(
    private readonly audit: AuditService,
    private readonly events: EventEmitter2,
    private readonly suppression: SuppressionChecker,
  ) {}

  async preview(
    access: WorkspaceAccess,
    campaignId: string,
    source: EnrollmentSource,
  ): Promise<EnrollmentPreview> {
    const campaign = await loadCampaign(access.db, access.workspaceId, campaignId);
    assertEditable(campaign, 'addLeads');
    const target = await this.leadTarget(access.db, access.workspaceId, campaign);
    const { ids, truncated } = await this.sourceContacts(access, target, source);
    const skipped: Skips = {};
    let eligible = 0;
    for (let i = 0; i < ids.length; i += BATCH) {
      const rows = await this.evaluate(
        access,
        access.db,
        campaign,
        target,
        ids.slice(i, i + BATCH),
      );
      eligible += rows.filter((r) => r.reason === null).length;
      addSkips(skipped, tallySkips(rows.map((r) => r.reason)));
    }
    return { total: ids.length, eligible, skipped, truncated };
  }

  async enroll(
    access: WorkspaceAccess,
    campaignId: string,
    source: EnrollmentSource,
    meta: RequestMeta,
  ): Promise<EnrollmentResult> {
    const workspaceId = access.workspaceId;
    const campaign = await loadCampaign(access.db, workspaceId, campaignId);
    assertEditable(campaign, 'addLeads');
    const target = await this.leadTarget(access.db, workspaceId, campaign);
    const { ids, truncated } = await this.sourceContacts(access, target, source);

    const skipped: Skips = {};
    let enrolled = 0;
    let leadsCreated = 0;
    for (let i = 0; i < ids.length; i += BATCH) {
      const batch = ids.slice(i, i + BATCH);
      const result = await access.db.$transaction(async (raw) => {
        const tx = raw as unknown as TenantClient;
        const rows = await this.evaluate(access, tx, campaign, target, batch);
        const eligible = rows.filter((r) => r.reason === null);
        let created = 0;
        const needLead = eligible.flatMap((r) => (r.newLead ? [r.newLead] : []));
        if (needLead.length > 0 && target.activeIcpId && target.personas) {
          created = await createLeadsForIcp(
            tx,
            workspaceId,
            target.activeIcpId,
            target.personas,
            needLead,
          );
          const fresh = await tx.lead.findMany({
            where: {
              workspaceId,
              icpId: target.activeIcpId,
              contactId: { in: needLead.map((c) => c.id) },
            },
            select: { id: true, contactId: true },
          });
          const byContact = new Map(fresh.map((l) => [l.contactId, l.id]));
          for (const r of eligible) if (!r.leadId) r.leadId = byContact.get(r.contactId) ?? null;
        }
        const insertable = eligible.filter((r) => r.leadId !== null);
        const inserted =
          insertable.length > 0
            ? (
                await tx.campaignRecipient.createMany({
                  data: insertable.map((r) => ({
                    workspaceId,
                    campaignId,
                    contactId: r.contactId,
                    leadId: r.leadId!,
                    status: 'PENDING' as const,
                  })),
                  // A concurrent enrollment (here or in another campaign) wins the unique keys.
                  skipDuplicates: true,
                })
              ).count
            : 0;
        const skips = tallySkips(rows.map((r) => r.reason));
        const lost = eligible.length - inserted;
        if (lost > 0) skips.IN_ANOTHER_CAMPAIGN = (skips.IN_ANOTHER_CAMPAIGN ?? 0) + lost;
        return { inserted, created, skips };
      });
      enrolled += result.inserted;
      leadsCreated += result.created;
      addSkips(skipped, result.skips);
    }

    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      if (enrolled > 0) await this.reapproveIfNeeded(tx, access, campaign, meta);
      await this.audit.record(
        {
          action: 'campaign.leads_enrolled',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaignId,
          metadata: {
            source: source.kind,
            enrolled,
            skipped: Object.values(skipped).reduce((s, n) => s + n, 0),
            leadsCreated,
          },
        },
        meta,
        tx,
      );
    });
    if (leadsCreated > 0) {
      const event: LeadInputsChangedEvent = { workspaceId, actorUserId: access.userId };
      this.events.emit(LEAD_INPUTS_CHANGED, event);
    }
    return { enrolled, leadsCreated, skipped, truncated };
  }

  /**
   * SND-07: stops leads of a campaign by hand. Live leads become STOPPED (`manual_stop`), their
   * drafts are superseded and queued sends released; others are reported as skipped.
   */
  async stop(
    access: WorkspaceAccess,
    campaignId: string,
    body: StopEnrollmentsRequest,
    meta: RequestMeta,
  ): Promise<StopEnrollmentsResult> {
    const workspaceId = access.workspaceId;
    await loadCampaign(access.db, workspaceId, campaignId);
    const ids = [...new Set(body.enrollmentIds)];
    return access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const stopped = await endEnrollments(
        tx,
        workspaceId,
        { ids, campaignId },
        'STOP',
        'manual_stop',
        new Date(),
      );
      await this.audit.record(
        {
          action: 'campaign.leads_stopped',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaignId,
          metadata: { stopped: stopped.length, skipped: ids.length - stopped.length },
        },
        meta,
        tx,
      );
      return { updated: stopped.length, skipped: ids.length - stopped.length };
    });
  }

  /**
   * Removes leads that were never contacted (ADR-0057). After launch an activated lead without
   * any message can still be removed (ADR-0062); contacted leads are stopped instead.
   */
  async remove(
    access: WorkspaceAccess,
    campaignId: string,
    body: RemoveEnrollmentsRequest,
    meta: RequestMeta,
  ): Promise<{ removed: number }> {
    const workspaceId = access.workspaceId;
    const campaign = await loadCampaign(access.db, workspaceId, campaignId);
    assertEditable(campaign, 'removeLeads');
    return access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const { count } = await tx.campaignRecipient.deleteMany({
        where: {
          workspaceId,
          campaignId,
          id: { in: body.enrollmentIds },
          status: { in: [...LIVE_RECIPIENT_STATUSES] },
          lastSentAt: null,
          scheduledSendAt: null,
          messages: { none: {} },
        },
      });
      if (count > 0) await this.reapproveIfNeeded(tx, access, campaign, meta);
      await this.audit.record(
        {
          action: 'campaign.leads_removed',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaignId,
          metadata: { removed: count },
        },
        meta,
        tx,
      );
      return { removed: count };
    });
  }

  /** Leads changed on a submitted or scheduled campaign: back to Draft (APR-04 AC3). */
  private async reapproveIfNeeded(
    tx: TenantClient,
    access: WorkspaceAccess,
    campaign: CampaignHead,
    meta: RequestMeta,
  ): Promise<void> {
    if (!needsReapprovalOnChange(campaign.status)) return;
    const draft = await returnToDraftOnConfigChange(
      tx,
      campaign,
      access.workspaceId,
      access.userId,
      this.audit,
      meta,
    );
    await tx.campaign.updateMany({
      where: { id: campaign.id, workspaceId: access.workspaceId, status: campaign.status },
      data: { ...draft, rowVersion: { increment: 1 } },
    });
  }

  private async leadTarget(
    db: TenantClient,
    workspaceId: string,
    campaign: CampaignHead,
  ): Promise<LeadTarget> {
    const icp = await db.icp.findFirstOrThrow({
      where: { id: campaign.icpId, workspaceId },
      select: { lineageId: true },
    });
    const active = await db.icp.findFirst({
      where: { workspaceId, lineageId: icp.lineageId, status: 'ACTIVE', deletedAt: null },
      select: { id: true },
    });
    const personas = active ? await activeIcpPersonas(db, workspaceId, active.id) : null;
    return { lineageId: icp.lineageId, activeIcpId: active?.id ?? null, personas };
  }

  /** Contact ids of the source, at most MAX_ENROLLMENT_SOURCE (the rest is reported as truncated). */
  private async sourceContacts(
    access: WorkspaceAccess,
    target: LeadTarget,
    source: EnrollmentSource,
  ): Promise<{ ids: string[]; truncated: boolean }> {
    const workspaceId = access.workspaceId;
    let ids: string[];
    switch (source.kind) {
      case 'contacts':
        ids = source.contactIds;
        break;
      case 'list': {
        const list = await access.db.leadList.findFirst({
          where: { id: source.leadListId, workspaceId, deletedAt: null },
          select: { id: true },
        });
        if (!list) throw new DomainError('NOT_FOUND', 'Lead list not found.');
        const members = await access.db.leadListMember.findMany({
          where: { workspaceId, leadListId: list.id },
          select: { lead: { select: { contactId: true } } },
          orderBy: { addedAt: 'asc' },
          take: MAX_ENROLLMENT_SOURCE * 2,
        });
        ids = [...new Set(members.map((m) => m.lead.contactId))];
        break;
      }
      case 'tiers':
      case 'discoveryRun': {
        const tiers = source.tiers.filter((t) => t !== 'UNSCORED');
        const or: Prisma.LeadWhereInput[] = [];
        if (tiers.length > 0) or.push({ tier: { in: tiers } });
        if (source.tiers.includes('UNSCORED')) or.push({ tier: null });
        const leads = await access.db.lead.findMany({
          where: {
            workspaceId,
            icp: { lineageId: target.lineageId },
            // Quick start and lead refill enroll only the leads their own run added (ADR-0064).
            ...(source.kind === 'discoveryRun' ? { discoveryRunId: source.discoveryRunId } : {}),
            contact: { deletedAt: null },
            OR: or,
          },
          select: { contactId: true },
          distinct: ['contactId'],
          orderBy: [{ contactId: 'asc' }],
          take: MAX_ENROLLMENT_SOURCE + 1,
        });
        ids = leads.map((l) => l.contactId);
        break;
      }
    }
    const truncated = ids.length > MAX_ENROLLMENT_SOURCE;
    return { ids: truncated ? ids.slice(0, MAX_ENROLLMENT_SOURCE) : ids, truncated };
  }

  private async evaluate(
    access: WorkspaceAccess,
    db: TenantClient,
    campaign: CampaignHead,
    target: LeadTarget,
    contactIds: readonly string[],
  ): Promise<Evaluated[]> {
    const workspaceId = access.workspaceId;
    const contacts = await db.contact.findMany({
      where: { workspaceId, id: { in: [...contactIds] } },
      select: contactSelect(target.lineageId),
    });
    const byId = new Map(contacts.map((c) => [c.id, c]));
    const hit = await this.suppression.check(workspaceId, {
      emails: contacts.flatMap((c) => (c.email ? [c.email] : [])),
      domains: contacts.flatMap((c) => (c.company ? [c.company.domain] : [])),
    });
    const recipients = await db.campaignRecipient.findMany({
      where: {
        workspaceId,
        contactId: { in: [...contactIds] },
        OR: [{ campaignId: campaign.id }, { status: { in: [...LIVE_RECIPIENT_STATUSES] } }],
      },
      select: { contactId: true, campaignId: true },
    });
    const inThis = new Set(
      recipients.filter((r) => r.campaignId === campaign.id).map((r) => r.contactId),
    );
    const elsewhere = new Set(
      recipients.filter((r) => r.campaignId !== campaign.id).map((r) => r.contactId),
    );
    const policy = workspaceCountryPolicy(access.settings);
    const canCreateLead = target.activeIcpId !== null && target.personas !== null;

    return contactIds.map((contactId) => {
      const c = byId.get(contactId);
      if (!c) return { contactId, reason: 'CONTACT_UNAVAILABLE', leadId: null, newLead: null };
      const lead = c.leads.find((l) => l.icpId === campaign.icpId) ?? c.leads[0] ?? null;
      const country = evaluateCountryPolicy(
        { country: c.country, lawfulBasis: c.lawfulBasis },
        policy,
      );
      const reason = enrollmentSkipReason(
        {
          inThisCampaign: inThis.has(contactId),
          contactDeleted: c.deletedAt !== null,
          contactStatus: c.status,
          companyStatus: c.company?.status ?? null,
          suppressed:
            (c.email !== null && hit.emails.has(c.email)) ||
            (c.company !== null && hit.domains.has(normalizeDomain(c.company.domain))),
          email: c.email,
          emailStatus: c.emailStatus,
          verificationPending: c.verificationRequestedAt !== null,
          leadStage: lead?.stage ?? null,
          notInterested: c.leads.some((l) => l.stage === 'NOT_INTERESTED'),
          countryStatus: country.status,
          hasLead: lead !== null || canCreateLead,
          liveElsewhere: elsewhere.has(contactId),
        },
        { allowCatchAll: campaign.allowCatchAll },
      );
      return {
        contactId,
        reason,
        leadId: lead?.id ?? null,
        newLead:
          reason === null && !lead
            ? { id: c.id, title: c.title, seniority: c.seniority, department: c.department }
            : null,
      };
    });
  }
}
