import { Injectable } from '@nestjs/common';
import {
  type LeadRunFailureCode,
  type LeadRunStatus,
  type LeadRunTier,
  OPEN_LEAD_RUN_STATUSES,
} from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import { createTenantClient, type TenantClient } from '../../../tenancy/tenant-client.js';
import {
  type WorkspaceAccess,
  WorkspaceAccessService,
} from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { NotificationDispatcher } from '../../notifications/index.js';
import { discoveryRunReadiness } from '../../prospecting/index.js';
import { preparingDone, refillTapped } from '../domain/index.js';
import { LeadRunJobs } from '../infrastructure/lead-run-jobs.js';
import { DraftGenerationService } from './draft-generation.service.js';
import { EnrollmentsService } from './enrollments.service.js';
import { LeadRefillStopper } from './lead-refill.stopper.js';

/** How often a run waiting for verification and scoring looks again. */
export const LEAD_RUN_POLL_MS = 60_000;

const OPEN = new Set<string>(OPEN_LEAD_RUN_STATUSES);
/** Campaign statuses that take no new leads: the run ends. */
const CLOSED_CAMPAIGN = new Set(['COMPLETED', 'ARCHIVED']);

export type LeadRunOutcome = 'waiting' | 'done' | 'failed' | 'skipped';

type RunRow = {
  id: string;
  workspaceId: string;
  campaignId: string;
  kind: 'QUICK_START' | 'REFILL';
  status: LeadRunStatus;
  discoveryRunId: string;
  actorUserId: string;
  tiers: string[];
  preparingSince: Date | null;
};

const runSelect = {
  id: true,
  workspaceId: true,
  campaignId: true,
  kind: true,
  status: true,
  discoveryRunId: true,
  actorUserId: true,
  tiers: true,
  preparingSince: true,
} as const;

/** What a finished (or vanished) run reports. */
function outcomeOf(run: RunRow | null): LeadRunOutcome {
  if (!run) return 'skipped';
  return run.status === 'DONE' ? 'done' : run.status === 'FAILED' ? 'failed' : 'skipped';
}

/** A stage could not go on: the run ends FAILED with this code. */
class LeadRunStop extends Error {
  constructor(readonly code: LeadRunFailureCode) {
    super(code);
  }
}

/**
 * Drives one campaign lead run (CAM-13 Quick start, CAM-14 lead refill, ADR-0064) through
 * FINDING → PREPARING → ENROLLING → DRAFTING → DONE. Each stage commits before the next starts
 * and every stage is safe to repeat: the job, the `discovery_run.finished` listener and the
 * `campaign-lead-runs` reconciler may all call `advance` for the same run. The run acts as the
 * user who started it, so their membership and permissions are checked again at each stage.
 * Drafts it writes still wait for a person's approval (AIC-ACT-DRAFT unchanged).
 */
@Injectable()
export class LeadRunAdvancer {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workspaces: WorkspaceAccessService,
    private readonly enrollments: EnrollmentsService,
    private readonly drafts: DraftGenerationService,
    private readonly jobs: LeadRunJobs,
    private readonly notifications: NotificationDispatcher,
    private readonly audit: AuditService,
    private readonly stopper: LeadRefillStopper,
    @InjectPinoLogger(LeadRunAdvancer.name) private readonly logger: PinoLogger,
  ) {}

  async advance(
    workspaceId: string,
    leadRunId: string,
    requestId = 'lead-run',
  ): Promise<LeadRunOutcome> {
    const db = createTenantClient(this.prisma, workspaceId);
    // At most one pass per stage; a waiting stage returns early.
    for (let pass = 0; pass < OPEN_LEAD_RUN_STATUSES.length + 1; pass++) {
      const run: RunRow | null = await db.campaignLeadRun.findFirst({
        where: { id: leadRunId, workspaceId },
        select: runSelect,
      });
      if (!run || !OPEN.has(run.status)) return pass === 0 ? 'skipped' : outcomeOf(run);
      try {
        const step = await this.step(db, run, { requestId });
        if (step === 'waiting') return 'waiting';
      } catch (error) {
        if (error instanceof LeadRunStop) {
          await this.fail(db, run, error.code, requestId);
          return 'failed';
        }
        throw error;
      }
    }
    return 'waiting';
  }

  /** Runs the run's current stage; 'next' when it moved on, 'waiting' when it must wait. */
  private async step(
    db: TenantClient,
    run: RunRow,
    meta: RequestMeta & { requestId: string },
  ): Promise<'next' | 'waiting'> {
    const campaign = await db.campaign.findFirst({
      where: { id: run.campaignId, workspaceId: run.workspaceId },
      select: { status: true, deletedAt: true },
    });
    if (!campaign || campaign.deletedAt || CLOSED_CAMPAIGN.has(campaign.status)) {
      throw new LeadRunStop('CAMPAIGN_UNAVAILABLE');
    }
    switch (run.status) {
      case 'FINDING':
        return this.finding(db, run, meta.requestId);
      case 'PREPARING':
        return this.preparing(db, run, meta.requestId);
      case 'ENROLLING':
        return this.enrolling(db, run, meta);
      case 'DRAFTING':
        return this.drafting(db, run, meta);
      default:
        return 'waiting';
    }
  }

  private async finding(
    db: TenantClient,
    run: RunRow,
    requestId: string,
  ): Promise<'next' | 'waiting'> {
    const discovery = await db.discoveryRun.findFirst({
      where: { id: run.discoveryRunId, workspaceId: run.workspaceId },
      select: { status: true, resultsNew: true },
    });
    if (!discovery) throw new LeadRunStop('DISCOVERY_FAILED');
    if (discovery.status === 'FAILED') throw new LeadRunStop('DISCOVERY_FAILED');
    if (discovery.status === 'CANCELED') throw new LeadRunStop('DISCOVERY_CANCELED');
    // Planned or awaiting confirmation: Quick start failed to start it and marked the run FAILED;
    // queued or running: the `discovery_run.finished` listener wakes the run up.
    if (discovery.status !== 'COMPLETED') return 'waiting';
    const moved = await this.move(db, run, 'PREPARING', {
      found: discovery.resultsNew,
      preparingSince: new Date(),
    });
    if (!moved) return 'next';
    // Verification and scoring start from the same event: give them a head start.
    await this.jobs.enqueue(
      {
        workspaceId: run.workspaceId,
        leadRunId: run.id,
        actorUserId: run.actorUserId,
        requestId,
        trigger: 'poll',
      },
      LEAD_RUN_POLL_MS,
    );
    return 'waiting';
  }

  private async preparing(
    db: TenantClient,
    run: RunRow,
    requestId: string,
  ): Promise<'next' | 'waiting'> {
    const access = await this.actor(run);
    const ready = await discoveryRunReadiness(db, run.workspaceId, run.discoveryRunId);
    // With auto-verify on, a never-verified address is about to be picked up: wait for it too.
    const pendingVerification =
      ready.pendingVerification + (access.settings.autoVerify ? ready.unverified : 0);
    const now = new Date();
    if (
      !preparingDone({
        pendingVerification,
        pendingScoring: ready.pendingScoring,
        preparingSince: run.preparingSince ?? now,
        now,
      })
    ) {
      // Touch the row so the reconciler leaves a run that is still being looked after.
      await db.campaignLeadRun.updateMany({
        where: { id: run.id, workspaceId: run.workspaceId, status: 'PREPARING' },
        data: { preparingSince: run.preparingSince ?? now },
      });
      await this.jobs.enqueue(
        {
          workspaceId: run.workspaceId,
          leadRunId: run.id,
          actorUserId: run.actorUserId,
          requestId,
          trigger: 'poll',
        },
        LEAD_RUN_POLL_MS,
      );
      return 'waiting';
    }
    await this.move(db, run, 'ENROLLING');
    return 'next';
  }

  private async enrolling(
    db: TenantClient,
    run: RunRow,
    meta: RequestMeta & { requestId: string },
  ): Promise<'next' | 'waiting'> {
    const access = await this.actor(run, 'campaigns.edit');
    try {
      // Safe to repeat: the unique keys skip leads already enrolled.
      await this.enrollments.enroll(
        access,
        run.campaignId,
        {
          kind: 'discoveryRun',
          discoveryRunId: run.discoveryRunId,
          tiers: run.tiers as LeadRunTier[],
        },
        meta,
      );
    } catch (error) {
      throw this.mapError(error);
    }
    const enrolled = await db.campaignRecipient.count({
      where: {
        workspaceId: run.workspaceId,
        campaignId: run.campaignId,
        lead: { discoveryRunId: run.discoveryRunId },
      },
    });
    if (run.kind === 'REFILL' && refillTapped(enrolled)) {
      await this.stopper.stop(run.workspaceId, run.campaignId, 'ICP_TAPPED', {
        requestId: meta.requestId,
        leadRunId: run.id,
      });
    }
    await this.move(db, run, enrolled > 0 ? 'DRAFTING' : 'DONE', {
      enrolled,
      ...(enrolled > 0 ? {} : { finishedAt: new Date() }),
    });
    if (enrolled === 0) await this.notify(run, 'campaign.lead_run_done', meta.requestId);
    return 'next';
  }

  private async drafting(
    db: TenantClient,
    run: RunRow,
    meta: RequestMeta & { requestId: string },
  ): Promise<'next' | 'waiting'> {
    const access = await this.actor(run, 'drafts.generate');
    try {
      // Step 1 for this run's leads only; leads that already have a live draft are skipped.
      await this.drafts.generate(access, run.campaignId, {}, meta, {
        discoveryRunId: run.discoveryRunId,
      });
    } catch (error) {
      const reason = error instanceof DomainError ? error.extensions?.reason : undefined;
      if (reason !== 'NOTHING_TO_GENERATE') throw this.mapError(error);
    }
    const draftsQueued = await db.messageDraft.count({
      where: {
        workspaceId: run.workspaceId,
        status: { not: 'SUPERSEDED' },
        step: { stepOrder: 1 },
        recipient: { campaignId: run.campaignId, lead: { discoveryRunId: run.discoveryRunId } },
      },
    });
    const moved = await this.move(db, run, 'DONE', { draftsQueued, finishedAt: new Date() });
    if (moved) {
      await this.audit.record(
        {
          action: 'campaign.lead_run_finished',
          workspaceId: run.workspaceId,
          actorType: 'SYSTEM',
          actorUserId: run.actorUserId,
          targetType: 'campaign',
          targetId: run.campaignId,
          metadata: { leadRunId: run.id, kind: run.kind, draftsQueued },
        },
        meta,
        db,
      );
      await this.notify(run, 'campaign.lead_run_done', meta.requestId);
    }
    // The loop reads the run again and reports it done.
    return 'next';
  }

  /** The run's user, still a member with the permissions the stage needs. */
  private async actor(
    run: RunRow,
    ...needs: Array<'campaigns.edit' | 'drafts.generate'>
  ): Promise<WorkspaceAccess> {
    let access: WorkspaceAccess;
    try {
      access = await this.workspaces.forUser(run.actorUserId, run.workspaceId);
    } catch {
      throw new LeadRunStop('ACTOR_NO_ACCESS');
    }
    if (needs.some((p) => !access.can(p))) throw new LeadRunStop('ACTOR_NO_ACCESS');
    return access;
  }

  private mapError(error: unknown): unknown {
    if (!(error instanceof DomainError)) return error;
    switch (error.code) {
      case 'CREDITS_INSUFFICIENT':
        return new LeadRunStop('NO_CREDITS');
      case 'PERMISSION_DENIED':
        return new LeadRunStop('ACTOR_NO_ACCESS');
      case 'NOT_FOUND':
      case 'ILLEGAL_STATE_TRANSITION':
        return new LeadRunStop('CAMPAIGN_UNAVAILABLE');
      default:
        return error;
    }
  }

  /** Moves the run on when it is still at the stage it was read at. */
  private async move(
    db: TenantClient,
    run: RunRow,
    status: LeadRunStatus,
    data: Record<string, unknown> = {},
  ): Promise<boolean> {
    const { count } = await db.campaignLeadRun.updateMany({
      where: { id: run.id, workspaceId: run.workspaceId, status: run.status },
      data: { ...data, status },
    });
    return count === 1;
  }

  private async fail(
    db: TenantClient,
    run: RunRow,
    code: LeadRunFailureCode,
    requestId: string,
  ): Promise<void> {
    const moved = await this.move(db, run, 'FAILED', { failureCode: code, finishedAt: new Date() });
    if (!moved) return;
    this.logger.info(
      { workspaceId: run.workspaceId, leadRunId: run.id, campaignId: run.campaignId, code },
      'Campaign lead run failed',
    );
    await this.audit.record(
      {
        action: 'campaign.lead_run_failed',
        workspaceId: run.workspaceId,
        actorType: 'SYSTEM',
        actorUserId: run.actorUserId,
        targetType: 'campaign',
        targetId: run.campaignId,
        metadata: { leadRunId: run.id, kind: run.kind, code },
      },
      { requestId },
      db,
    );
    if (run.kind === 'REFILL') {
      // The run's failure email already tells them refill stopped.
      await this.stopper.stop(
        run.workspaceId,
        run.campaignId,
        code === 'ACTOR_NO_ACCESS' ? 'ACTOR_NO_ACCESS' : 'RUN_FAILED',
        { requestId, leadRunId: run.id, notify: false },
      );
    }
    await this.notify(run, 'campaign.lead_run_failed', requestId);
  }

  /** The run's user, and for a refill also the workspace Owner. */
  private async notify(
    run: Pick<RunRow, 'workspaceId' | 'campaignId' | 'id' | 'kind' | 'actorUserId'>,
    template: 'campaign.lead_run_done' | 'campaign.lead_run_failed',
    requestId: string,
  ): Promise<void> {
    const to = new Set([run.actorUserId]);
    if (run.kind === 'REFILL') {
      const owner = await this.prisma.workspaceMember.findFirst({
        where: { workspaceId: run.workspaceId, roleKey: 'OWNER' },
        select: { userId: true },
      });
      if (owner) to.add(owner.userId);
    }
    for (const id of to) {
      await this.notifications.email(
        template,
        { type: 'user', id },
        { workspaceId: run.workspaceId, requestId, campaignId: run.campaignId, leadRunId: run.id },
      );
    }
  }
}
