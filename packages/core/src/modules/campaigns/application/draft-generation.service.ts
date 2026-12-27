import { Injectable } from '@nestjs/common';
import type {
  DraftStatus,
  DraftSummary,
  GenerateDraftsRequest,
  GenerateDraftsResult,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { CREDIT_COSTS_MILLI } from '../../../platform/billing/plans.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { CreditsService } from '../../billing/index.js';
import { firstDayVolume, LIVE_DRAFT_STATUSES } from '../domain/index.js';
import { DraftJobs } from '../infrastructure/draft-jobs.js';
import { campaignNotFound } from './campaign-guards.js';
import { campaignSenders } from './campaign-senders.js';

const MILLI = 1000;
/** Campaigns that can still get drafts (P3.4 writes later steps for Active ones). */
const GENERATABLE = new Set(['DRAFT', 'PENDING_APPROVAL', 'SCHEDULED', 'ACTIVE', 'PAUSED']);

/** Credits one draft costs at the campaign's autonomy (L0 templates are free, APR-02). */
export function creditsPerDraft(autonomyLevel: string): number {
  return autonomyLevel === 'L0' ? 0 : CREDIT_COSTS_MILLI.AI_DRAFT / MILLI;
}

/**
 * Drafts that pass the quality bar of "Approve all that pass" (APR-01 AC5, ADR-0064): needing
 * review, no lint issue at all and no injection suspicion. Mirrors `passesQualityBar`.
 */
export function passingDraftsWhere(workspaceId: string, campaignId: string, stepId?: string) {
  return {
    workspaceId,
    recipient: { campaignId },
    ...(stepId ? { stepId } : {}),
    status: 'NEEDS_REVIEW' as const,
    hasBlockingIssues: false,
    injectionSuspected: false,
    lintWarnings: { equals: [] },
  };
}

/**
 * "Generate drafts" and the draft summary (CAM-04, ADR-0058). The API creates one
 * PENDING_GENERATION row per enrolled lead without a live draft for the step and enqueues
 * `draft.generate` after commit; the worker charges 1 credit per stored clean draft.
 */
@Injectable()
export class DraftGenerationService {
  constructor(
    private readonly audit: AuditService,
    private readonly credits: CreditsService,
    private readonly jobs: DraftJobs,
  ) {}

  async summary(access: WorkspaceAccess, campaignId: string): Promise<DraftSummary> {
    const workspaceId = access.workspaceId;
    const campaign = await access.db.campaign.findFirst({
      where: { id: campaignId, workspaceId, deletedAt: null },
      select: {
        id: true,
        autonomyLevel: true,
        dailyCap: true,
        generationPausedReason: true,
        generationPausedAt: true,
        steps: {
          orderBy: { stepOrder: 'asc' },
          select: { id: true, stepOrder: true, intent: true },
        },
      },
    });
    if (!campaign) throw campaignNotFound();
    const first = campaign.steps[0];
    const [groups, issueGroups, pending, step1Live, step1Approved, senders, balance] =
      await Promise.all([
        access.db.messageDraft.groupBy({
          by: ['stepId', 'status'],
          where: { workspaceId, recipient: { campaignId } },
          _count: { _all: true },
        }),
        access.db.messageDraft.groupBy({
          by: ['hasBlockingIssues'],
          where: { workspaceId, recipient: { campaignId }, status: 'NEEDS_REVIEW' },
          _count: { _all: true },
        }),
        access.db.campaignRecipient.count({
          where: { workspaceId, campaignId, status: 'PENDING' },
        }),
        first
          ? access.db.campaignRecipient.count({
              where: {
                workspaceId,
                campaignId,
                status: { in: ['PENDING', 'ACTIVE'] },
                currentStepOrder: 0,
                drafts: { some: { stepId: first.id, status: { in: [...LIVE_DRAFT_STATUSES] } } },
              },
            })
          : Promise.resolve(0),
        first
          ? access.db.messageDraft.count({
              where: {
                workspaceId,
                stepId: first.id,
                status: 'APPROVED',
                recipient: { campaignId, status: { in: ['PENDING', 'ACTIVE'] } },
              },
            })
          : Promise.resolve(0),
        campaignSenders(access.db, workspaceId, campaignId),
        this.credits.balance(workspaceId),
      ]);
    // Leads still before their first email: the ones a step-1 draft is for.
    const live = await access.db.campaignRecipient.count({
      where: {
        workspaceId,
        campaignId,
        status: { in: ['PENDING', 'ACTIVE'] },
        currentStepOrder: 0,
      },
    });
    const warnings = await this.withWarnings(access.db, workspaceId, campaignId);
    const [passing, suspected] = await Promise.all([
      access.db.messageDraft.count({ where: passingDraftsWhere(workspaceId, campaignId) }),
      access.db.messageDraft.count({
        where: {
          workspaceId,
          recipient: { campaignId },
          status: 'NEEDS_REVIEW',
          injectionSuspected: true,
        },
      }),
    ]);

    const byStatus: Partial<Record<DraftStatus, number>> = {};
    const perStep = new Map<string, Partial<Record<DraftStatus, number>>>();
    let total = 0;
    for (const g of groups) {
      const n = g._count._all;
      total += n;
      byStatus[g.status] = (byStatus[g.status] ?? 0) + n;
      const s = perStep.get(g.stepId) ?? {};
      s[g.status] = (s[g.status] ?? 0) + n;
      perStep.set(g.stepId, s);
    }
    return {
      total,
      byStatus,
      steps: campaign.steps.map((s) => ({
        stepId: s.id,
        stepOrder: s.stepOrder,
        intent: s.intent,
        byStatus: perStep.get(s.id) ?? {},
      })),
      blocking: issueGroups.find((g) => g.hasBlockingIssues)?._count._all ?? 0,
      withWarnings: warnings,
      passing,
      suspected,
      toGenerate: Math.max(0, live - step1Live),
      creditsPerDraft: creditsPerDraft(campaign.autonomyLevel),
      creditsAvailable: Number(balance.availableMillicredits) / MILLI,
      firstDayVolume: firstDayVolume({
        pendingLeads: pending,
        senders,
        campaignDailyCap: campaign.dailyCap,
      }),
      step1Approved,
      generationPaused:
        campaign.generationPausedReason === 'OUT_OF_CREDITS' && campaign.generationPausedAt
          ? { reason: 'OUT_OF_CREDITS', since: campaign.generationPausedAt.toISOString() }
          : null,
    };
  }

  /** NEEDS_REVIEW drafts without a blocking issue but with at least one warning. */
  private async withWarnings(
    db: TenantClient,
    workspaceId: string,
    campaignId: string,
  ): Promise<number> {
    return db.messageDraft.count({
      where: {
        workspaceId,
        recipient: { campaignId },
        status: 'NEEDS_REVIEW',
        hasBlockingIssues: false,
        NOT: { lintWarnings: { equals: [] } },
      },
    });
  }

  async generate(
    access: WorkspaceAccess,
    campaignId: string,
    body: GenerateDraftsRequest,
    meta: RequestMeta,
    /** A lead run drafts only the leads its discovery run found (CAM-13, CAM-14; ADR-0064). */
    scope?: { discoveryRunId: string },
  ): Promise<GenerateDraftsResult> {
    const workspaceId = access.workspaceId;
    const campaign = await access.db.campaign.findFirst({
      where: { id: campaignId, workspaceId, deletedAt: null },
      select: {
        id: true,
        status: true,
        autonomyLevel: true,
        steps: {
          orderBy: { stepOrder: 'asc' },
          select: { id: true, stepOrder: true, subjectTemplate: true, bodyTemplate: true },
        },
      },
    });
    if (!campaign) throw campaignNotFound();
    if (!GENERATABLE.has(campaign.status)) {
      throw new DomainError(
        'ILLEGAL_STATE_TRANSITION',
        `Drafts can't be written for a ${campaign.status.toLowerCase()} campaign.`,
        { extensions: { reason: 'CAMPAIGN_NOT_EDITABLE', campaignStatus: campaign.status } },
      );
    }
    const step = body.stepId ? campaign.steps.find((s) => s.id === body.stepId) : campaign.steps[0];
    if (!step) throw new DomainError('NOT_FOUND', 'Step not found.');
    const template = campaign.autonomyLevel === 'L0';
    if (template && (!step.subjectTemplate?.trim() || !step.bodyTemplate?.trim())) {
      throw new DomainError(
        'UNPROCESSABLE',
        'Manual mode writes emails from your templates. Add a subject and body template to this step first.',
        { extensions: { reason: 'TEMPLATE_MISSING', stepId: step.id } },
      );
    }
    const perDraft = creditsPerDraft(campaign.autonomyLevel);
    if (perDraft > 0) {
      const balance = await this.credits.balance(workspaceId);
      if (balance.availableMillicredits < BigInt(CREDIT_COSTS_MILLI.AI_DRAFT)) {
        throw new DomainError(
          'CREDITS_INSUFFICIENT',
          'Each AI draft uses 1 credit and none are available. Buy credits to write drafts.',
          { extensions: { required: perDraft, available: 0 } },
        );
      }
    }

    const { created, alreadyLive } = await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      // Only leads that have not reached this step yet: a lead past it has its sent draft.
      const recipients = await tx.campaignRecipient.findMany({
        where: {
          workspaceId,
          campaignId,
          status: { in: ['PENDING', 'ACTIVE'] },
          currentStepOrder: { lt: step.stepOrder },
          ...(scope ? { lead: { discoveryRunId: scope.discoveryRunId } } : {}),
        },
        select: {
          id: true,
          drafts: {
            where: { stepId: step.id },
            select: { id: true, status: true, version: true },
          },
        },
      });
      if (recipients.length === 0) {
        throw new DomainError('UNPROCESSABLE', 'Add leads to the campaign before writing drafts.', {
          extensions: { reason: 'NOTHING_TO_GENERATE' },
        });
      }
      const live = (s: string) => (LIVE_DRAFT_STATUSES as readonly string[]).includes(s);
      const todo = recipients.filter((r) => !r.drafts.some((d) => live(d.status)));
      const failed = todo.flatMap((r) =>
        r.drafts.filter((d) => d.status === 'GENERATION_FAILED').map((d) => d.id),
      );
      if (failed.length) {
        await tx.messageDraft.updateMany({
          where: { workspaceId, id: { in: failed }, status: 'GENERATION_FAILED' },
          data: { status: 'SUPERSEDED', rowVersion: { increment: 1 } },
        });
      }
      const rows = todo.map((r) => ({
        workspaceId,
        recipientId: r.id,
        stepId: step.id,
        version: r.drafts.reduce((m, d) => Math.max(m, d.version), 0) + 1,
        subject: '',
        bodyText: '',
        status: 'PENDING_GENERATION' as const,
        origin: template ? ('TEMPLATE' as const) : ('AI' as const),
      }));
      const ids = rows.length
        ? (await tx.messageDraft.createManyAndReturn({ data: rows, select: { id: true } })).map(
            (d) => d.id,
          )
        : [];
      // A manual "Generate" with credits available ends an out-of-credits pause.
      await tx.campaign.updateMany({
        where: { id: campaignId, workspaceId, generationPausedReason: { not: null } },
        data: { generationPausedReason: null, generationPausedAt: null },
      });
      await this.audit.record(
        {
          action: 'drafts.generate_requested',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaignId,
          metadata: {
            stepId: step.id,
            queued: ids.length,
            origin: template ? 'TEMPLATE' : 'AI',
            ...(scope ? { discoveryRunId: scope.discoveryRunId } : {}),
          },
        },
        meta,
        tx,
      );
      return { created: ids, alreadyLive: recipients.length - todo.length };
    });

    await this.jobs.enqueueMany(
      created.map((draftId) => ({
        workspaceId,
        draftId,
        actorUserId: access.userId,
        requestId: meta.requestId ?? 'api',
      })),
    );
    return { queued: created.length, alreadyLive, credits: created.length * perDraft };
  }
}
