import { Inject, Injectable } from '@nestjs/common';
import {
  type ApprovalItem,
  type ApprovalPage,
  type ApprovalQuery,
  type CampaignStatus,
  type LaunchCheck,
  LaunchCheckSchema,
  type LaunchChecks,
  type LaunchResult,
} from '@lga/contracts';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { ApiEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import { CREDIT_COSTS_MILLI, isPlanKey, PLANS } from '../../../platform/billing/plans.js';
import { staleVersion } from '../../../platform/http/etag.js';
import { afterDesc, decodeCursor, pageOf } from '../../../platform/pagination/cursor.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { CreditsService, paymentBlocks } from '../../billing/index.js';
import { Notifier } from '../../notifications/index.js';
import { launchReadiness } from '../../workspaces/index.js';
import {
  campaignConfigHash,
  campaignTransition,
  evaluateLaunchChecks,
  evaluateResumeChecks,
  parseLeadRefill,
  type LaunchCheckInput,
  type LaunchCheckResult,
  sequenceProblems,
} from '../domain/index.js';
import { campaignNotFound, releaseScheduledSends } from './campaign-guards.js';
import { CampaignQueries } from './campaign.queries.js';
import { campaignSenders } from './campaign-senders.js';
import { personOf, userNames } from './people.js';

/** Campaigns that use a plan slot (10-billing §4: ACTIVE + SCHEDULED). */
/** Campaigns that take one of the plan's active-campaign slots. */
export const SLOT_STATUSES: CampaignStatus[] = ['ACTIVE', 'SCHEDULED'];
const APPROVER_ROLES = ['OWNER', 'ADMIN'];

const approvalNotFound = () => new DomainError('NOT_FOUND', 'Launch request not found.');

function activeLimitLock(workspaceId: string): string {
  return `limit:activeCampaigns:${workspaceId}`;
}

function checksFailed(result: LaunchCheckResult): DomainError {
  return new DomainError(
    'LAUNCH_CHECKS_FAILED',
    'Some launch checks failed. Fix them and try again.',
    {
      extensions: {
        reason: 'LAUNCH_CHECKS_FAILED',
        checks: result.checks.filter((c) => c.blocking && c.status === 'FAIL'),
      },
    },
  );
}

/** The stored check snapshot; entries in an older shape (before ADR-0058) are left out. */
export function checksOf(value: unknown): LaunchCheck[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((v) => {
    const parsed = LaunchCheckSchema.safeParse(v);
    return parsed.success ? [parsed.data] : [];
  });
}

/**
 * Launch checks, launch and the Member → Admin launch approval (APR-03, APR-04, ADR-0017,
 * ADR-0058). Permissions are checked by the routes: `campaigns.launch` is resolved from the
 * `launchRequiresApproval` setting, so a Member never launches directly while it is ON.
 * Nothing is sent here; the P3.4 scheduler sends for ACTIVE campaigns.
 */
@Injectable()
export class LaunchService {
  constructor(
    @Inject(APP_CONFIG) private readonly env: ApiEnv,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly credits: CreditsService,
    private readonly queries: CampaignQueries,
    private readonly notifier: Notifier,
  ) {}

  // ---------------------------------------------------------------- checks

  async checks(access: WorkspaceAccess, campaignId: string): Promise<LaunchChecks> {
    const result = await this.evaluate(access, campaignId);
    return { ready: result.ready, checks: result.checks, checkedAt: new Date().toISOString() };
  }

  private async evaluate(access: WorkspaceAccess, campaignId: string): Promise<LaunchCheckResult> {
    return evaluateLaunchChecks(await this.facts(access, campaignId));
  }

  /** What the launch (and resume) checks read, gathered fresh. */
  private async facts(access: WorkspaceAccess, campaignId: string): Promise<LaunchCheckInput> {
    const workspaceId = access.workspaceId;
    const campaign = await access.db.campaign.findFirst({
      where: { id: campaignId, workspaceId, deletedAt: null },
      select: {
        id: true,
        autonomyLevel: true,
        dailyCap: true,
        steps: {
          orderBy: { stepOrder: 'asc' },
          select: {
            id: true,
            stepOrder: true,
            type: true,
            intent: true,
            delayDays: true,
            businessDaysOnly: true,
            threadMode: true,
            aiInstructions: true,
            subjectTemplate: true,
            bodyTemplate: true,
          },
        },
      },
    });
    if (!campaign) throw campaignNotFound();
    const first = campaign.steps[0];
    const [workspace, pendingLeads, senders, step1Approved, balance, used] = await Promise.all([
      this.prisma.workspace.findUniqueOrThrow({
        where: { id: workspaceId },
        select: {
          status: true,
          sendingStanding: true,
          physicalAddress: true,
          privacyNoticeUrl: true,
          planKey: true,
          subscription: { select: { gracePeriodEndsAt: true } },
        },
      }),
      access.db.campaignRecipient.count({
        where: { workspaceId, campaignId, status: 'PENDING' },
      }),
      campaignSenders(access.db, workspaceId, campaignId),
      first
        ? access.db.messageDraft.count({
            where: {
              workspaceId,
              stepId: first.id,
              status: 'APPROVED',
              recipient: { campaignId, status: 'PENDING' },
            },
          })
        : Promise.resolve(0),
      this.credits.balance(workspaceId),
      access.db.campaign.count({
        where: {
          workspaceId,
          deletedAt: null,
          status: { in: SLOT_STATUSES },
          id: { not: campaignId },
        },
      }),
    ]);
    const footer = launchReadiness(workspace);
    const steps = campaign.steps.map((s) => ({ ...s, intent: s.intent, threadMode: s.threadMode }));
    return {
      footer: {
        physicalAddress: !footer.missing.includes('physicalAddress'),
        privacyNotice: !footer.missing.includes('privacyNoticeUrl'),
      },
      workspace: {
        status: workspace.status,
        sendingStanding: workspace.sendingStanding,
        pastDueGraceOver:
          workspace.status === 'PAST_DUE' &&
          paymentBlocks(workspace.status, workspace.subscription?.gracePeriodEndsAt, new Date()),
      },
      pendingLeads,
      steps: steps.length,
      sequenceProblems: sequenceProblems(steps).length,
      autonomy: campaign.autonomyLevel,
      stepsMissingTemplate: steps.filter(
        (s) => !s.subjectTemplate?.trim() || !s.bodyTemplate?.trim(),
      ).length,
      senders,
      campaignDailyCap: campaign.dailyCap,
      step1Approved,
      credits: {
        available: Number(balance.availableMillicredits),
        perDraft: campaign.autonomyLevel === 'L0' ? 0 : CREDIT_COSTS_MILLI.AI_DRAFT,
      },
      activeCampaigns: {
        used,
        limit: isPlanKey(workspace.planKey) ? PLANS[workspace.planKey].limits.activeCampaigns : 0,
      },
    };
  }

  // ---------------------------------------------------------------- launch

  async launch(
    access: WorkspaceAccess,
    campaignId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<LaunchResult> {
    const workspaceId = access.workspaceId;
    const campaign = await this.head(access.db, workspaceId, campaignId);
    if (campaign.rowVersion !== expectedVersion) throw staleVersion();
    const now = new Date();
    const startNow = !campaign.startAt || campaign.startAt <= now;
    const next = campaignTransition(campaign.status, { type: 'LAUNCH', startNow });
    if (!next) throw this.illegal(campaign.status, 'launched');
    const result = await this.evaluate(access, campaignId);
    if (!result.ready) throw checksFailed(result);

    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      await this.assertSlot(tx, workspaceId, campaignId, result);
      const { count } = await tx.campaign.updateMany({
        where: { id: campaignId, workspaceId, rowVersion: expectedVersion, status: 'DRAFT' },
        data: {
          status: next,
          launchedAt: next === 'ACTIVE' ? now : null,
          // A direct launch records the launcher as the approver (ADR-0058).
          approvedByUserId: access.userId,
          approvedAt: now,
          generationPausedReason: null,
          generationPausedAt: null,
          rowVersion: { increment: 1 },
        },
      });
      if (count === 0) throw staleVersion();
      await this.audit.record(
        {
          action: 'campaign.launched',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaignId,
          metadata: { status: next, direct: true },
        },
        meta,
        tx,
      );
    });
    return { campaign: await this.queries.setup(access, campaignId) };
  }

  async submit(
    access: WorkspaceAccess,
    campaignId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<LaunchResult> {
    const workspaceId = access.workspaceId;
    const campaign = await this.head(access.db, workspaceId, campaignId);
    if (campaign.rowVersion !== expectedVersion) throw staleVersion();
    const next = campaignTransition(campaign.status, { type: 'SUBMIT' });
    if (!next) throw this.illegal(campaign.status, 'submitted');
    const result = await this.evaluate(access, campaignId);
    if (!result.ready) throw checksFailed(result);
    const configHash = await this.configHash(access.db, workspaceId, campaignId);

    const approvalId = await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const { count } = await tx.campaign.updateMany({
        where: { id: campaignId, workspaceId, rowVersion: expectedVersion, status: 'DRAFT' },
        data: { status: next, rowVersion: { increment: 1 } },
      });
      if (count === 0) throw staleVersion();
      const approval = await tx.campaignApproval.create({
        data: {
          workspaceId,
          campaignId,
          requestedByUserId: access.userId,
          launchCheckSnapshot: result.checks,
          configHash,
        },
        select: { id: true },
      });
      await this.audit.record(
        {
          action: 'campaign.submitted_for_approval',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaignId,
          metadata: { approvalId: approval.id },
        },
        meta,
        tx,
      );
      return approval.id;
    });

    // APR-04 AC1: every Owner and Admin except the requester is told (after commit).
    const approvers = await this.prisma.workspaceMember.findMany({
      where: { workspaceId, roleKey: { in: APPROVER_ROLES }, userId: { not: access.userId } },
      select: { userId: true, user: { select: { name: true, deletedAt: true } } },
    });
    const live = approvers.filter((a) => !a.user.deletedAt);
    await this.notifier.notify({
      workspaceId,
      type: 'campaign.launch_requested',
      userIds: live.map((a) => a.userId),
      refs: { campaignId, approvalId },
      occurrence: approvalId,
      requestId: meta.requestId,
      actorUserId: access.userId,
    });
    return {
      campaign: await this.queries.setup(access, campaignId),
      approvers: live.map((a) => a.user.name ?? 'an Admin'),
    };
  }

  async approve(
    access: WorkspaceAccess,
    approvalId: string,
    meta: RequestMeta,
  ): Promise<LaunchResult> {
    const workspaceId = access.workspaceId;
    const approval = await this.pendingApproval(access, approvalId);
    const campaignId = approval.campaignId;
    const campaign = await this.head(access.db, workspaceId, campaignId);
    const now = new Date();
    const startNow = !campaign.startAt || campaign.startAt <= now;
    const next = campaignTransition(campaign.status, { type: 'APPROVE', startNow });
    if (!next) throw this.illegal(campaign.status, 'approved');

    // ADR-0017: a change since submission makes the request stale; it is canceled.
    const hash = await this.configHash(access.db, workspaceId, campaignId);
    if (hash !== approval.configHash) {
      await access.db.$transaction(async (raw) => {
        const tx = raw as unknown as TenantClient;
        await tx.campaignApproval.updateMany({
          where: { id: approvalId, workspaceId, status: 'PENDING' },
          data: { status: 'CANCELED', decidedAt: now },
        });
        await tx.campaign.updateMany({
          where: { id: campaignId, workspaceId, status: 'PENDING_APPROVAL' },
          data: { status: 'DRAFT', rowVersion: { increment: 1 } },
        });
        await this.audit.record(
          {
            action: 'campaign.approval_stale',
            workspaceId,
            actorUserId: access.userId,
            targetType: 'campaign',
            targetId: campaignId,
            metadata: { approvalId },
          },
          meta,
          tx,
        );
      });
      throw new DomainError(
        'CONFLICT',
        'The campaign changed after it was submitted. It is back in Draft and needs a new request.',
        { extensions: { reason: 'APPROVAL_STALE' } },
      );
    }
    const result = await this.evaluate(access, campaignId);
    if (!result.ready) throw checksFailed(result);

    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      await this.assertSlot(tx, workspaceId, campaignId, result);
      const decided = await tx.campaignApproval.updateMany({
        where: { id: approvalId, workspaceId, status: 'PENDING' },
        data: { status: 'APPROVED', decidedByUserId: access.userId, decidedAt: now },
      });
      if (decided.count === 0) throw this.notPending();
      const { count } = await tx.campaign.updateMany({
        where: {
          id: campaignId,
          workspaceId,
          status: 'PENDING_APPROVAL',
          rowVersion: campaign.rowVersion,
        },
        data: {
          status: next,
          launchedAt: next === 'ACTIVE' ? now : null,
          approvedByUserId: access.userId,
          approvedAt: now,
          generationPausedReason: null,
          generationPausedAt: null,
          rowVersion: { increment: 1 },
        },
      });
      if (count === 0) throw staleVersion();
      await this.audit.record(
        {
          action: 'campaign.launch_approved',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaignId,
          metadata: { approvalId, status: next },
        },
        meta,
        tx,
      );
    });
    await this.notifyRequester(approval, access, meta);
    return { campaign: await this.queries.setup(access, campaignId) };
  }

  async reject(
    access: WorkspaceAccess,
    approvalId: string,
    comment: string,
    meta: RequestMeta,
  ): Promise<LaunchResult> {
    const workspaceId = access.workspaceId;
    const approval = await this.pendingApproval(access, approvalId);
    const campaignId = approval.campaignId;
    const campaign = await this.head(access.db, workspaceId, campaignId);
    const next = campaignTransition(campaign.status, { type: 'REJECT' });
    if (!next) throw this.illegal(campaign.status, 'rejected');
    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const decided = await tx.campaignApproval.updateMany({
        where: { id: approvalId, workspaceId, status: 'PENDING' },
        data: {
          status: 'REJECTED',
          decidedByUserId: access.userId,
          decidedAt: new Date(),
          comment,
        },
      });
      if (decided.count === 0) throw this.notPending();
      await tx.campaign.updateMany({
        where: { id: campaignId, workspaceId, status: 'PENDING_APPROVAL' },
        data: {
          status: next,
          approvedAt: null,
          approvedByUserId: null,
          rowVersion: { increment: 1 },
        },
      });
      await this.audit.record(
        {
          action: 'campaign.launch_rejected',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaignId,
          metadata: { approvalId },
        },
        meta,
        tx,
      );
    });
    await this.notifyRequester(approval, access, meta);
    return { campaign: await this.queries.setup(access, campaignId) };
  }

  async listApprovals(access: WorkspaceAccess, query: ApprovalQuery): Promise<ApprovalPage> {
    const workspaceId = access.workspaceId;
    const position = decodeCursor(query.cursor, this.env.SESSION_PEPPER);
    const rows = await access.db.campaignApproval.findMany({
      where: {
        workspaceId,
        status: query.status,
        campaign: { deletedAt: null },
        ...afterDesc('createdAt', position),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      select: {
        id: true,
        status: true,
        comment: true,
        requestedByUserId: true,
        decidedByUserId: true,
        launchCheckSnapshot: true,
        createdAt: true,
        decidedAt: true,
        campaign: {
          select: {
            id: true,
            name: true,
            status: true,
            startAt: true,
            businessProfile: { select: { name: true } },
            _count: { select: { steps: true, mailboxes: true } },
          },
        },
      },
    });
    const page = pageOf(rows, query.limit, (r) => r.createdAt, this.env.SESSION_PEPPER);
    const ids = page.rows.map((r) => r.campaign.id);
    const enrolled = ids.length
      ? await access.db.campaignRecipient.groupBy({
          by: ['campaignId'],
          where: {
            workspaceId,
            campaignId: { in: ids },
            status: { in: ['PENDING', 'ACTIVE', 'PAUSED'] },
          },
          _count: { _all: true },
        })
      : [];
    const enrolledBy = new Map(enrolled.map((e) => [e.campaignId, e._count._all]));
    const names = await userNames(
      this.prisma,
      page.rows.flatMap((r) => [r.requestedByUserId, r.decidedByUserId]),
    );
    const data: ApprovalItem[] = page.rows.map((r) => ({
      id: r.id,
      status: r.status,
      comment: r.comment,
      campaign: {
        id: r.campaign.id,
        name: r.campaign.name,
        status: r.campaign.status,
        businessProfileName: r.campaign.businessProfile.name,
        enrolled: enrolledBy.get(r.campaign.id) ?? 0,
        steps: r.campaign._count.steps,
        senders: r.campaign._count.mailboxes,
        startAt: r.campaign.startAt?.toISOString() ?? null,
      },
      requestedBy: personOf(names, r.requestedByUserId),
      decidedBy: personOf(names, r.decidedByUserId),
      checks: checksOf(r.launchCheckSnapshot),
      createdAt: r.createdAt.toISOString(),
      decidedAt: r.decidedAt?.toISOString() ?? null,
    }));
    return { data, nextCursor: page.nextCursor };
  }

  // ---------------------------------------------------------------- pause and resume

  /** The checks a paused campaign must pass to resume (SND-07, ADR-0062). */
  async resumeChecks(access: WorkspaceAccess, campaignId: string): Promise<LaunchChecks> {
    const result = evaluateResumeChecks(await this.facts(access, campaignId));
    return { ready: result.ready, checks: result.checks, checkedAt: new Date().toISOString() };
  }

  /**
   * SND-07 AC1: Active → Paused (MANUAL). Scheduled slots are released at once; a send job that
   * was already queued finds the campaign not Active in its claim transaction (SP-03) and does
   * nothing, so no new send starts after the pause. A message already going out finishes.
   */
  async pause(
    access: WorkspaceAccess,
    campaignId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<LaunchResult> {
    const workspaceId = access.workspaceId;
    const campaign = await this.head(access.db, workspaceId, campaignId);
    this.assertControls(access, campaign.createdByUserId);
    if (campaign.rowVersion !== expectedVersion) throw staleVersion();
    const next = campaignTransition(campaign.status, { type: 'PAUSE' });
    if (!next) throw this.illegal(campaign.status, 'paused');
    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      const { count } = await tx.campaign.updateMany({
        where: { id: campaignId, workspaceId, rowVersion: expectedVersion, status: 'ACTIVE' },
        data: { status: next, pausedReason: 'MANUAL', rowVersion: { increment: 1 } },
      });
      if (count === 0) throw staleVersion();
      const released = await releaseScheduledSends(tx, workspaceId, campaignId);
      await this.audit.record(
        {
          action: 'campaign.paused',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaignId,
          metadata: { reason: 'MANUAL', releasedSends: released },
        },
        meta,
        tx,
      );
    });
    return { campaign: await this.queries.setup(access, campaignId) };
  }

  /**
   * SND-07 AC1: Paused → Active once the resume checks pass. A campaign paused for its bounce
   * rate is resumed only by an Owner or Admin (`campaigns.approve_launch`), after the list was
   * cleaned up. No new approval: nothing approved can change while paused.
   */
  async resume(
    access: WorkspaceAccess,
    campaignId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<LaunchResult> {
    const workspaceId = access.workspaceId;
    const campaign = await this.head(access.db, workspaceId, campaignId);
    this.assertControls(access, campaign.createdByUserId);
    if (campaign.rowVersion !== expectedVersion) throw staleVersion();
    const next = campaignTransition(campaign.status, { type: 'RESUME' });
    if (!next) throw this.illegal(campaign.status, 'resumed');
    if (campaign.pausedReason === 'BOUNCE_THRESHOLD' && !access.can('campaigns.approve_launch')) {
      throw new DomainError(
        'PERMISSION_DENIED',
        'This campaign was paused for its bounce rate. An Owner or Admin has to resume it.',
        { extensions: { reason: 'BOUNCE_PAUSE_NEEDS_ADMIN' } },
      );
    }
    const result = evaluateResumeChecks(await this.facts(access, campaignId));
    if (!result.ready) throw checksFailed(result);
    await access.db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      await this.assertSlot(tx, workspaceId, campaignId, result);
      const { count } = await tx.campaign.updateMany({
        where: { id: campaignId, workspaceId, rowVersion: expectedVersion, status: 'PAUSED' },
        data: { status: next, pausedReason: null, rowVersion: { increment: 1 } },
      });
      if (count === 0) throw staleVersion();
      await this.audit.record(
        {
          action: 'campaign.resumed',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'campaign',
          targetId: campaignId,
          metadata: { from: campaign.pausedReason ?? null },
        },
        meta,
        tx,
      );
    });
    return { campaign: await this.queries.setup(access, campaignId) };
  }

  /** Members control only the campaigns they created; Owners and Admins control all. */
  private assertControls(access: WorkspaceAccess, createdByUserId: string | null): void {
    if (access.roleKey !== 'MEMBER' || createdByUserId === access.userId) return;
    throw new DomainError(
      'PERMISSION_DENIED',
      'Only the campaign creator, an Owner or an Admin can pause or resume it.',
    );
  }

  // ---------------------------------------------------------------- helpers

  private async head(db: TenantClient, workspaceId: string, campaignId: string) {
    const row = await db.campaign.findFirst({
      where: { id: campaignId, workspaceId, deletedAt: null },
      select: {
        id: true,
        status: true,
        rowVersion: true,
        startAt: true,
        pausedReason: true,
        createdByUserId: true,
      },
    });
    if (!row) throw campaignNotFound();
    return row;
  }

  private async pendingApproval(access: WorkspaceAccess, approvalId: string) {
    const approval = await access.db.campaignApproval.findFirst({
      where: { id: approvalId, workspaceId: access.workspaceId, campaign: { deletedAt: null } },
      select: {
        id: true,
        status: true,
        campaignId: true,
        requestedByUserId: true,
        configHash: true,
      },
    });
    if (!approval) throw approvalNotFound();
    if (approval.status !== 'PENDING') throw this.notPending();
    // TM-02: nobody approves or rejects their own request.
    if (approval.requestedByUserId === access.userId) {
      throw new DomainError(
        'PERMISSION_DENIED',
        'Someone else has to review your own launch request.',
        { extensions: { reason: 'SELF_APPROVAL' } },
      );
    }
    return approval;
  }

  /** The config hash of what an approver approves: live leads, steps, senders (ADR-0017). */
  async configHash(db: TenantClient, workspaceId: string, campaignId: string): Promise<string> {
    const [enrollments, steps, senders, campaign] = await Promise.all([
      db.campaignRecipient.findMany({
        where: { workspaceId, campaignId, status: { in: ['PENDING', 'ACTIVE', 'PAUSED'] } },
        select: { id: true },
      }),
      db.campaignStep.findMany({
        where: { workspaceId, campaignId },
        select: {
          stepOrder: true,
          intent: true,
          delayDays: true,
          threadMode: true,
          aiInstructions: true,
          subjectTemplate: true,
          bodyTemplate: true,
        },
      }),
      db.campaignMailbox.findMany({
        where: { workspaceId, campaignId },
        select: { inboxConnectionId: true, weight: true },
      }),
      db.campaign.findFirst({ where: { id: campaignId, workspaceId }, select: { settings: true } }),
    ]);
    return campaignConfigHash({
      enrollmentIds: enrollments.map((e) => e.id),
      steps: steps.map((s) => ({ ...s, instructions: s.aiInstructions })),
      senders: senders.map((s) => ({ mailboxId: s.inboxConnectionId, weight: s.weight })),
      leadRefill: parseLeadRefill(campaign?.settings),
    });
  }

  /** The plan's active-campaign slot, re-counted under a lock so two launches can't both take it. */
  private async assertSlot(
    tx: TenantClient,
    workspaceId: string,
    campaignId: string,
    result: LaunchCheckResult,
  ): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${activeLimitLock(workspaceId)}, 0))`;
    const ws = await this.prisma.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: { planKey: true },
    });
    const limit = isPlanKey(ws.planKey) ? PLANS[ws.planKey].limits.activeCampaigns : 0;
    if (limit === null) return;
    const used = await tx.campaign.count({
      where: {
        workspaceId,
        deletedAt: null,
        status: { in: SLOT_STATUSES },
        id: { not: campaignId },
      },
    });
    if (used < limit) return;
    const check = result.checks.find((c) => c.id === 'ACTIVE_CAMPAIGN_LIMIT');
    throw checksFailed({
      ...result,
      ready: false,
      checks: [
        {
          id: 'ACTIVE_CAMPAIGN_LIMIT',
          status: 'FAIL',
          blocking: true,
          detail: check?.detail ?? `${used} of ${limit} active campaigns in use.`,
          fix: 'campaigns',
        },
      ],
    });
  }

  private async notifyRequester(
    approval: { id: string; campaignId: string; requestedByUserId: string | null },
    access: WorkspaceAccess,
    meta: RequestMeta,
  ): Promise<void> {
    if (!approval.requestedByUserId) return;
    await this.notifier.notify({
      workspaceId: access.workspaceId,
      type: 'campaign.launch_decided',
      userIds: [approval.requestedByUserId],
      refs: { campaignId: approval.campaignId, approvalId: approval.id },
      occurrence: approval.id,
      requestId: meta.requestId,
      actorUserId: access.userId,
    });
  }

  private illegal(status: CampaignStatus, verb: string): DomainError {
    return new DomainError(
      'ILLEGAL_STATE_TRANSITION',
      `A ${status.toLowerCase().replace('_', ' ')} campaign can't be ${verb}.`,
      { extensions: { reason: 'CAMPAIGN_NOT_EDITABLE', campaignStatus: status } },
    );
  }

  private notPending(): DomainError {
    return new DomainError('CONFLICT', 'This launch request was already decided or canceled.', {
      extensions: { reason: 'APPROVAL_NOT_PENDING' },
    });
  }
}
