import { Inject, Injectable } from '@nestjs/common';
import {
  MAX_APPROVE_PASSING,
  MAX_BULK_APPROVE,
  type ApprovePassingRequest,
  type ApprovePassingResult,
  type BulkApproveRequest,
  type BulkApproveResult,
  type DraftDetail,
  type DraftListItem,
  type DraftPage,
  type DraftQuery,
  type DraftStatus,
  type EditDraftRequest,
  type LintIssue,
  type RegenerateDraftRequest,
} from '@lga/contracts';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { ApiEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { staleVersion } from '../../../platform/http/etag.js';
import { afterDesc, decodeCursor, pageOf } from '../../../platform/pagination/cursor.js';
import {
  hasBlocking,
  lintDraft,
  toPlainText,
} from '../../../platform/ai/prompts/draft-generate/lint.js';
import { lintContextFor } from '../../../platform/ai/prompts/draft-generate/v1.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { CreditsService } from '../../billing/index.js';
import { launchReadiness } from '../../workspaces/index.js';
import { draftTransition, enrollmentTransition, passingCountChanged } from '../domain/index.js';
import { DraftJobs } from '../infrastructure/draft-jobs.js';
import { campaignNotFound, guardedUpdate, returnToDraftOnConfigChange } from './campaign-guards.js';
import { loadDraftContext } from './draft-context.js';
import { draftContentHash } from './draft-generation.runner.js';
import { creditsPerDraft, passingDraftsWhere } from './draft-generation.service.js';
import { personOf, userNames } from './people.js';

const draftNotFound = () => new DomainError('NOT_FOUND', 'Draft not found.');

const listSelect = {
  id: true,
  status: true,
  origin: true,
  version: true,
  subject: true,
  bodyText: true,
  hasBlockingIssues: true,
  lintWarnings: true,
  failureCode: true,
  rowVersion: true,
  createdAt: true,
  updatedAt: true,
  step: { select: { id: true, stepOrder: true, intent: true } },
  recipient: {
    select: {
      id: true,
      campaignId: true,
      lead: { select: { id: true, tier: true, score: true } },
      contact: {
        select: {
          id: true,
          fullName: true,
          title: true,
          company: { select: { name: true } },
        },
      },
    },
  },
} as const;

type ListRow = Prisma.MessageDraftGetPayload<{ select: typeof listSelect }>;

/** Stored lint issues; older or malformed rows read as none. */
export function issuesOf(value: unknown): LintIssue[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((v): LintIssue[] => {
    if (!v || typeof v !== 'object') return [];
    const i = v as Record<string, unknown>;
    if (typeof i.code !== 'string' || typeof i.message !== 'string') return [];
    if (i.severity !== 'BLOCK' && i.severity !== 'WARN') return [];
    return [
      {
        code: i.code,
        severity: i.severity,
        message: i.message,
        ...(typeof i.excerpt === 'string' ? { excerpt: i.excerpt } : {}),
      },
    ];
  });
}

function toListItem(row: ListRow): DraftListItem {
  const issues = issuesOf(row.lintWarnings);
  return {
    id: row.id,
    status: row.status,
    origin: row.origin,
    version: row.version,
    subject: row.subject,
    preview: row.bodyText.replace(/\s+/g, ' ').trim().slice(0, 160),
    hasBlockingIssues: row.hasBlockingIssues,
    blockingCount: issues.filter((i) => i.severity === 'BLOCK').length,
    warningCount: issues.filter((i) => i.severity === 'WARN').length,
    failureCode: row.failureCode,
    step: { id: row.step.id, stepOrder: row.step.stepOrder, intent: row.step.intent },
    lead: row.recipient.lead,
    contact: {
      id: row.recipient.contact.id,
      fullName: row.recipient.contact.fullName,
      title: row.recipient.contact.title,
      companyName: row.recipient.contact.company?.name ?? null,
    },
    rowVersion: row.rowVersion,
    updatedAt: row.updatedAt.toISOString(),
  };
}

type DraftHead = {
  id: string;
  status: DraftStatus;
  rowVersion: number;
  version: number;
  origin: 'AI' | 'TEMPLATE';
  recipientId: string;
  stepId: string;
  factIds: string[];
  hasBlockingIssues: boolean;
  lintWarnings: unknown;
  campaign: {
    id: string;
    status: string;
    autonomyLevel: string;
    createdByUserId: string | null;
    rowVersion: number;
  };
};

/**
 * The review queue (APR-01, APR-02, CAM-05; ADR-0058). Owners and Admins review every draft;
 * Members review drafts of campaigns they created (SECURITY §3.2 note ²). Edits are linted with
 * the same rules as the Copywriter's output; a draft with a blocking issue cannot be approved.
 * Rejecting a draft stops that lead (owner decision 2026-12-07).
 */
@Injectable()
export class DraftsService {
  constructor(
    @Inject(APP_CONFIG) private readonly env: ApiEnv,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly credits: CreditsService,
    private readonly jobs: DraftJobs,
  ) {}

  // ---------------------------------------------------------------- reads

  async list(access: WorkspaceAccess, campaignId: string, query: DraftQuery): Promise<DraftPage> {
    const workspaceId = access.workspaceId;
    const exists = await access.db.campaign.findFirst({
      where: { id: campaignId, workspaceId, deletedAt: null },
      select: { id: true },
    });
    if (!exists) throw new DomainError('NOT_FOUND', 'Campaign not found.');
    const position = decodeCursor(query.cursor, this.env.SESSION_PEPPER);
    const issueFilter: Prisma.MessageDraftWhereInput =
      query.issues === 'blocking'
        ? { hasBlockingIssues: true }
        : query.issues === 'warnings'
          ? { hasBlockingIssues: false, NOT: { lintWarnings: { equals: [] } } }
          : query.issues === 'clean'
            ? { lintWarnings: { equals: [] } }
            : {};
    const tier =
      query.tier === undefined
        ? {}
        : { lead: { tier: query.tier === 'UNSCORED' ? null : query.tier } };
    const rows = await access.db.messageDraft.findMany({
      where: {
        workspaceId,
        status: query.status,
        recipient: { campaignId, ...tier },
        ...(query.stepId ? { stepId: query.stepId } : {}),
        ...issueFilter,
        ...afterDesc('createdAt', position),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      select: listSelect,
    });
    const page = pageOf(rows, query.limit, (r) => r.createdAt, this.env.SESSION_PEPPER);
    return { data: page.rows.map(toListItem), nextCursor: page.nextCursor };
  }

  async detail(access: WorkspaceAccess, draftId: string): Promise<DraftDetail> {
    const workspaceId = access.workspaceId;
    const row = await access.db.messageDraft.findFirst({
      where: { id: draftId, workspaceId, recipient: { campaign: { deletedAt: null } } },
      select: {
        ...listSelect,
        instructions: true,
        factIds: true,
        editedByUserId: true,
        editedAt: true,
        approvedByUserId: true,
        approvedAt: true,
        recipient: {
          select: {
            ...listSelect.recipient.select,
            contact: { select: { ...listSelect.recipient.select.contact.select, email: true } },
            campaign: {
              select: { id: true, name: true, status: true, createdByUserId: true },
            },
          },
        },
      },
    });
    if (!row) throw draftNotFound();
    const [facts, names] = await Promise.all([
      row.factIds.length
        ? access.db.researchFact.findMany({
            where: { workspaceId, id: { in: row.factIds } },
            select: { id: true, statement: true, sourceUrl: true, sourceTitle: true },
          })
        : Promise.resolve([]),
      userNames(this.prisma, [row.editedByUserId, row.approvedByUserId]),
    ]);
    const base = toListItem(row);
    return {
      ...base,
      bodyText: row.bodyText,
      lintIssues: issuesOf(row.lintWarnings),
      factsUsed: facts,
      instructions: row.instructions,
      contact: { ...base.contact, email: row.recipient.contact.email },
      editedBy: personOf(names, row.editedByUserId),
      editedAt: row.editedAt?.toISOString() ?? null,
      approvedBy: personOf(names, row.approvedByUserId),
      approvedAt: row.approvedAt?.toISOString() ?? null,
      campaign: row.recipient.campaign,
    };
  }

  // ---------------------------------------------------------------- writes

  async edit(
    access: WorkspaceAccess,
    draftId: string,
    expectedVersion: number,
    body: EditDraftRequest,
    meta: RequestMeta,
  ): Promise<DraftDetail> {
    const workspaceId = access.workspaceId;
    const draft = await this.loadDraft(access.db, workspaceId, draftId);
    if (body.approve) this.assertReviewer(access, draft);
    const next = draftTransition(draft.status, { type: 'EDIT', approve: body.approve });
    if (!next) throw this.notReviewable(draft.status);
    if (draft.rowVersion !== expectedVersion) throw staleVersion();

    // The same lint as the Copywriter's output (CAM-05), against the same context.
    const subject = toPlainText(body.subject).text.replace(/\s+/g, ' ').trim();
    const text = toPlainText(body.bodyText);
    const ctx = await loadDraftContext(access.db, this.prisma, workspaceId, {
      recipientId: draft.recipientId,
      stepId: draft.stepId,
    });
    if (!ctx) throw draftNotFound();
    const aliases = draft.factIds.flatMap((id) => {
      const alias = ctx.aliasByFactId.get(id);
      return alias ? [alias] : [];
    });
    const issues = lintDraft(
      { subject, body: text.text },
      lintContextFor(ctx.lintVars, { factIds: aliases }, text.htmlRemoved),
    );
    const blocking = hasBlocking(issues);
    if (body.approve) {
      if (blocking) throw this.blockingIssues(issues);
      await this.assertFooter(workspaceId);
    }
    const now = new Date();
    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const { count } = await tx.messageDraft.updateMany({
        where: { id: draftId, workspaceId, rowVersion: expectedVersion, status: draft.status },
        data: {
          subject,
          bodyText: text.text,
          lintWarnings: issues as unknown as Prisma.InputJsonValue,
          hasBlockingIssues: blocking,
          contentHash: draftContentHash(subject, text.text),
          editedByUserId: access.userId,
          editedAt: now,
          status: next,
          approvedByUserId: next === 'APPROVED' ? access.userId : null,
          approvedAt: next === 'APPROVED' ? now : null,
          rowVersion: { increment: 1 },
        },
      });
      if (count === 0) throw staleVersion();
      await this.audit.record(
        {
          action: body.approve ? 'draft.edited_and_approved' : 'draft.edited',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'message_draft',
          targetId: draftId,
          metadata: {
            campaignId: draft.campaign.id,
            blocking,
            warningsAcknowledged: body.approve
              ? issues.filter((i) => i.severity === 'WARN').length
              : 0,
          },
        },
        meta,
        tx,
      );
    });
    return this.detail(access, draftId);
  }

  async approve(
    access: WorkspaceAccess,
    draftId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<DraftDetail> {
    const workspaceId = access.workspaceId;
    const draft = await this.loadDraft(access.db, workspaceId, draftId);
    this.assertReviewer(access, draft);
    if (!draftTransition(draft.status, { type: 'APPROVE' })) throw this.notReviewable(draft.status);
    if (draft.rowVersion !== expectedVersion) throw staleVersion();
    if (draft.hasBlockingIssues) throw this.blockingIssues(issuesOf(draft.lintWarnings));
    await this.assertFooter(workspaceId);
    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const { count } = await tx.messageDraft.updateMany({
        where: {
          id: draftId,
          workspaceId,
          rowVersion: expectedVersion,
          status: 'NEEDS_REVIEW',
          hasBlockingIssues: false,
        },
        data: {
          status: 'APPROVED',
          approvedByUserId: access.userId,
          approvedAt: new Date(),
          rowVersion: { increment: 1 },
        },
      });
      if (count === 0) throw staleVersion();
      await this.audit.record(
        {
          action: 'draft.approved',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'message_draft',
          targetId: draftId,
          metadata: {
            campaignId: draft.campaign.id,
            // Approving with warnings acknowledges them (CAM-05).
            warningsAcknowledged: issuesOf(draft.lintWarnings).filter((i) => i.severity === 'WARN')
              .length,
          },
        },
        meta,
        tx,
      );
    });
    return this.detail(access, draftId);
  }

  async bulkApprove(
    access: WorkspaceAccess,
    body: BulkApproveRequest,
    meta: RequestMeta,
  ): Promise<BulkApproveResult> {
    const workspaceId = access.workspaceId;
    const ids = [...new Set(body.ids)];
    const rows = await access.db.messageDraft.findMany({
      where: { workspaceId, id: { in: ids }, recipient: { campaign: { deletedAt: null } } },
      select: {
        id: true,
        status: true,
        hasBlockingIssues: true,
        recipient: { select: { campaign: { select: { id: true, createdByUserId: true } } } },
      },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const skipped: BulkApproveResult['skipped'] = [];
    const approvable: string[] = [];
    for (const id of ids) {
      const r = byId.get(id);
      if (!r) skipped.push({ id, reason: 'NOT_FOUND' });
      else if (!this.mayReview(access, r.recipient.campaign.createdByUserId))
        skipped.push({ id, reason: 'NOT_CAMPAIGN_OWNER' });
      else if (r.status !== 'NEEDS_REVIEW') skipped.push({ id, reason: 'NOT_REVIEWABLE' });
      else if (r.hasBlockingIssues) skipped.push({ id, reason: 'BLOCKING_ISSUES' });
      else approvable.push(id);
    }
    if (approvable.length === 0) return { approved: 0, skipped };
    await this.assertFooter(workspaceId);
    const approved = await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const { count } = await tx.messageDraft.updateMany({
        where: {
          workspaceId,
          id: { in: approvable },
          status: 'NEEDS_REVIEW',
          hasBlockingIssues: false,
        },
        data: {
          status: 'APPROVED',
          approvedByUserId: access.userId,
          approvedAt: new Date(),
          rowVersion: { increment: 1 },
        },
      });
      const campaigns = [...new Set(approvable.map((id) => byId.get(id)!.recipient.campaign.id))];
      await this.audit.record(
        {
          action: 'draft.bulk_approved',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          ...(campaigns.length === 1 ? { targetId: campaigns[0]! } : {}),
          metadata: { approved: count, skipped: skipped.length, campaigns: campaigns.length },
        },
        meta,
        tx,
      );
      return count;
    });
    return { approved, skipped };
  }

  /**
   * "Approve all that pass" (APR-01 AC5, ADR-0064): a reviewer approves, in one action, every
   * draft of the campaign that needs review and has no lint issue at all and no injection
   * suspicion. Drafts with warnings or blocks stay for a person to read. Each batch re-checks the
   * bar in its `where`, so a draft edited meanwhile is never approved on the old reading.
   */
  async approvePassing(
    access: WorkspaceAccess,
    campaignId: string,
    body: ApprovePassingRequest,
    meta: RequestMeta,
  ): Promise<ApprovePassingResult> {
    const workspaceId = access.workspaceId;
    const campaign = await access.db.campaign.findFirst({
      where: { id: campaignId, workspaceId, deletedAt: null },
      select: { id: true, createdByUserId: true },
    });
    if (!campaign) throw campaignNotFound();
    if (!this.mayReview(access, campaign.createdByUserId)) {
      throw new DomainError(
        'PERMISSION_DENIED',
        'Only the person who created this campaign, an Admin or the Owner can approve its drafts.',
        { extensions: { reason: 'NOT_CAMPAIGN_OWNER' } },
      );
    }
    const where = passingDraftsWhere(workspaceId, campaignId, body.stepId);
    const total = await access.db.messageDraft.count({ where });
    if (passingCountChanged(body.expectedCount, total)) {
      throw new DomainError(
        'CONFLICT',
        `${total} drafts pass now, more than the ${body.expectedCount} you confirmed. Check the number and confirm again.`,
        { extensions: { reason: 'PASSING_COUNT_CHANGED', passing: total } },
      );
    }
    if (total > 0) await this.assertFooter(workspaceId);

    let approved = 0;
    while (approved < MAX_APPROVE_PASSING) {
      const batch = await access.db.messageDraft.findMany({
        where,
        select: { id: true },
        orderBy: { id: 'asc' },
        take: Math.min(MAX_BULK_APPROVE, MAX_APPROVE_PASSING - approved),
      });
      if (batch.length === 0) break;
      const { count } = await access.db.messageDraft.updateMany({
        where: { ...where, id: { in: batch.map((d) => d.id) } },
        data: {
          status: 'APPROVED',
          approvedByUserId: access.userId,
          approvedAt: new Date(),
          rowVersion: { increment: 1 },
        },
      });
      approved += count;
      if (count === 0) break;
    }

    const stillNeeding = {
      workspaceId,
      recipient: { campaignId },
      status: 'NEEDS_REVIEW' as const,
    };
    const [remaining, warnings, blocking, suspected] = await Promise.all([
      access.db.messageDraft.count({ where }),
      access.db.messageDraft.count({
        where: {
          ...stillNeeding,
          hasBlockingIssues: false,
          injectionSuspected: false,
          NOT: { lintWarnings: { equals: [] } },
        },
      }),
      access.db.messageDraft.count({ where: { ...stillNeeding, hasBlockingIssues: true } }),
      access.db.messageDraft.count({
        where: { ...stillNeeding, hasBlockingIssues: false, injectionSuspected: true },
      }),
    ]);
    await this.audit.record(
      {
        action: 'draft.bulk_approved',
        workspaceId,
        actorUserId: access.userId,
        targetType: 'campaign',
        targetId: campaignId,
        metadata: {
          mode: 'passing',
          approved,
          remaining,
          warnings,
          blocking,
          suspected,
          ...(body.stepId ? { stepId: body.stepId } : {}),
        },
      },
      meta,
    );
    return { approved, remaining, excluded: { warnings, blocking, suspected } };
  }

  async regenerate(
    access: WorkspaceAccess,
    draftId: string,
    body: RegenerateDraftRequest,
    meta: RequestMeta,
  ): Promise<DraftDetail> {
    const workspaceId = access.workspaceId;
    const draft = await this.loadDraft(access.db, workspaceId, draftId);
    if (!['NEEDS_REVIEW', 'APPROVED', 'GENERATION_FAILED'].includes(draft.status)) {
      throw this.notReviewable(draft.status);
    }
    if (['COMPLETED', 'ARCHIVED'].includes(draft.campaign.status)) {
      throw new DomainError('ILLEGAL_STATE_TRANSITION', 'This campaign has ended.', {
        extensions: { reason: 'CAMPAIGN_NOT_EDITABLE', campaignStatus: draft.campaign.status },
      });
    }
    const template = draft.campaign.autonomyLevel === 'L0';
    if (creditsPerDraft(draft.campaign.autonomyLevel) > 0) {
      const balance = await this.credits.balance(workspaceId);
      if (balance.availableMillicredits < 1000n) {
        throw new DomainError(
          'CREDITS_INSUFFICIENT',
          'Regenerating uses 1 credit and none are available.',
          { extensions: { required: 1, available: 0 } },
        );
      }
    }
    const instructions = body.instructions?.trim() || null;
    const created = await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const { count } = await tx.messageDraft.updateMany({
        where: { id: draftId, workspaceId, status: draft.status },
        data: { status: 'SUPERSEDED', rowVersion: { increment: 1 } },
      });
      if (count === 0) throw staleVersion();
      const latest = await tx.messageDraft.aggregate({
        where: { workspaceId, recipientId: draft.recipientId, stepId: draft.stepId },
        _max: { version: true },
      });
      const row = await tx.messageDraft.create({
        data: {
          workspaceId,
          recipientId: draft.recipientId,
          stepId: draft.stepId,
          version: (latest._max.version ?? draft.version) + 1,
          subject: '',
          bodyText: '',
          status: 'PENDING_GENERATION',
          origin: template ? 'TEMPLATE' : 'AI',
          instructions: template ? null : instructions,
        },
        select: { id: true },
      });
      await this.audit.record(
        {
          action: 'draft.regenerate_requested',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'message_draft',
          targetId: row.id,
          metadata: {
            campaignId: draft.campaign.id,
            previousDraftId: draftId,
            withInstructions: instructions !== null,
          },
        },
        meta,
        tx,
      );
      return row.id;
    });
    await this.jobs.enqueueMany([
      {
        workspaceId,
        draftId: created,
        actorUserId: access.userId,
        requestId: meta.requestId ?? 'api',
      },
    ]);
    return this.detail(access, created);
  }

  /** Reject = don't email this lead: the draft is REJECTED and the enrollment STOPPED. */
  async reject(access: WorkspaceAccess, draftId: string, meta: RequestMeta): Promise<DraftDetail> {
    const workspaceId = access.workspaceId;
    const draft = await this.loadDraft(access.db, workspaceId, draftId);
    this.assertReviewer(access, draft);
    if (!draftTransition(draft.status, { type: 'REJECT' })) throw this.notReviewable(draft.status);
    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const { count } = await tx.messageDraft.updateMany({
        where: { id: draftId, workspaceId, status: draft.status },
        data: { status: 'REJECTED', rowVersion: { increment: 1 } },
      });
      if (count === 0) throw staleVersion();
      const recipient = await tx.campaignRecipient.findFirst({
        where: { id: draft.recipientId, workspaceId },
        select: { status: true },
      });
      const next = recipient ? enrollmentTransition(recipient.status, { type: 'STOP' }) : null;
      if (recipient && next) {
        await tx.campaignRecipient.updateMany({
          where: { id: draft.recipientId, workspaceId, status: recipient.status },
          data: { status: next, stopReason: 'draft_rejected', completedAt: new Date() },
        });
        // The lead's other unsent drafts go with it.
        await tx.messageDraft.updateMany({
          where: {
            workspaceId,
            recipientId: draft.recipientId,
            id: { not: draftId },
            status: { in: ['PENDING_GENERATION', 'NEEDS_REVIEW', 'APPROVED', 'GENERATION_FAILED'] },
          },
          data: { status: 'SUPERSEDED', rowVersion: { increment: 1 } },
        });
        // The leads changed: a submitted or scheduled campaign needs a new approval (ADR-0017).
        const back = await returnToDraftOnConfigChange(
          tx,
          { id: draft.campaign.id, status: draft.campaign.status as never },
          workspaceId,
          access.userId,
          this.audit,
          meta,
        );
        if (Object.keys(back).length) {
          await guardedUpdate(tx, workspaceId, draft.campaign.id, draft.campaign.rowVersion, back);
        }
      }
      await this.audit.record(
        {
          action: 'draft.rejected',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'message_draft',
          targetId: draftId,
          metadata: { campaignId: draft.campaign.id, recipientId: draft.recipientId },
        },
        meta,
        tx,
      );
    });
    return this.detail(access, draftId);
  }

  // ---------------------------------------------------------------- helpers

  private async loadDraft(
    db: TenantClient,
    workspaceId: string,
    draftId: string,
  ): Promise<DraftHead> {
    const row = await db.messageDraft.findFirst({
      where: { id: draftId, workspaceId, recipient: { campaign: { deletedAt: null } } },
      select: {
        id: true,
        status: true,
        rowVersion: true,
        version: true,
        origin: true,
        recipientId: true,
        stepId: true,
        factIds: true,
        hasBlockingIssues: true,
        lintWarnings: true,
        recipient: {
          select: {
            campaign: {
              select: {
                id: true,
                status: true,
                autonomyLevel: true,
                createdByUserId: true,
                rowVersion: true,
              },
            },
          },
        },
      },
    });
    if (!row) throw draftNotFound();
    const { recipient, ...rest } = row;
    return { ...rest, campaign: recipient.campaign };
  }

  /** Owners and Admins review any draft; Members only in campaigns they created. */
  private mayReview(access: WorkspaceAccess, createdByUserId: string | null): boolean {
    return access.roleKey !== 'MEMBER' || createdByUserId === access.userId;
  }

  private assertReviewer(access: WorkspaceAccess, draft: DraftHead): void {
    if (this.mayReview(access, draft.campaign.createdByUserId)) return;
    throw new DomainError(
      'PERMISSION_DENIED',
      'Only the person who created this campaign, an Admin or the Owner can approve its drafts.',
      { extensions: { reason: 'NOT_CAMPAIGN_OWNER' } },
    );
  }

  private notReviewable(status: DraftStatus): DomainError {
    return new DomainError(
      'ILLEGAL_STATE_TRANSITION',
      `This draft can't be changed while it is ${status.toLowerCase().replaceAll('_', ' ')}.`,
      { extensions: { reason: 'DRAFT_NOT_REVIEWABLE', draftStatus: status } },
    );
  }

  private blockingIssues(issues: readonly LintIssue[]): DomainError {
    return new DomainError(
      'UNPROCESSABLE',
      'Fix the highlighted problems before approving this draft.',
      {
        extensions: {
          reason: 'BLOCKING_ISSUES',
          issues: issues.filter((i) => i.severity === 'BLOCK').map((i) => i.code),
        },
      },
    );
  }

  /** Every email carries the postal address and privacy notice (CAN-SPAM, PECR; APR-03). */
  private async assertFooter(workspaceId: string): Promise<void> {
    const ws = await this.prisma.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: { physicalAddress: true, privacyNoticeUrl: true },
    });
    const readiness = launchReadiness(ws);
    if (readiness.ready) return;
    throw new DomainError(
      'UNPROCESSABLE',
      'Add your company postal address and privacy notice link in workspace settings before approving emails.',
      { extensions: { reason: 'FOOTER_INCOMPLETE', missing: readiness.missing } },
    );
  }
}
