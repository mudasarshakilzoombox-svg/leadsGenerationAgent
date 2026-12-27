import { Injectable } from '@nestjs/common';
import { creditsPerLead, OPEN_LEAD_RUN_STATUSES } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { createTenantClient, type TenantClient } from '../../../tenancy/tenant-client.js';
import {
  type WorkspaceAccess,
  WorkspaceAccessService,
} from '../../../tenancy/workspace-access.service.js';
import { DataProviderAccess } from '../../integrations/index.js';
import { DiscoveryService } from '../../prospecting/index.js';
import {
  combinedDailyCapacity,
  decideRefill,
  parseLeadRefill,
  refillMonthStart,
  sizeRefillPlan,
} from '../domain/index.js';
import { LeadRunJobs } from '../infrastructure/lead-run-jobs.js';
import { campaignSenders } from './campaign-senders.js';
import { LeadRefillStopper } from './lead-refill.stopper.js';

const MINUTE = 60_000;
/** An open run untouched this long lost its job: advance it again. */
const IDLE_MS = 5 * MINUTE;
const BATCH = 100;
/** Refills started per sweep at most (each makes provider calls). */
const REFILL_BATCH = 20;
const META = { requestId: 'lead-refill' } as const;

/**
 * `campaign-lead-runs` (06 §9, ADR-0064): open campaign lead runs that nobody advanced for 5
 * minutes (a lost job or a missed `discovery_run.finished`) are enqueued again. The advance is
 * idempotent, so a run that was only slow loses nothing.
 */
@Injectable()
export class CampaignLeadRunsReconciler implements Reconciler {
  readonly key = 'campaign-lead-runs';
  readonly description = 'Advance campaign lead runs whose job was lost';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: LeadRunJobs,
  ) {}

  async run(): Promise<ReconcileResult> {
    const rows = await this.prisma.campaignLeadRun.findMany({
      where: {
        status: { in: [...OPEN_LEAD_RUN_STATUSES] },
        updatedAt: { lt: new Date(Date.now() - IDLE_MS) },
      },
      orderBy: { updatedAt: 'asc' },
      take: BATCH,
      select: { id: true, workspaceId: true, actorUserId: true },
    });
    let acted = 0;
    for (const row of rows) {
      // Touch it so the next sweep waits another 5 minutes for this advance.
      await this.prisma.campaignLeadRun.updateMany({
        where: { id: row.id, status: { in: [...OPEN_LEAD_RUN_STATUSES] } },
        data: { updatedAt: new Date() },
      });
      if (
        await this.jobs.enqueue({
          workspaceId: row.workspaceId,
          leadRunId: row.id,
          actorUserId: row.actorUserId,
          requestId: 'reconciler',
          trigger: 'sweep',
        })
      ) {
        acted++;
      }
    }
    return { examined: rows.length, acted };
  }
}

/**
 * `campaign-lead-refill` (CAM-14, ADR-0064): an Active campaign with refill on whose leads
 * waiting for their first email drop below 2 days of sending starts a refill: a discovery run on
 * the ICP's active version, sized so its worst case fits the month's remaining credit cap, run as
 * the user who turned refill on. The cap was their confirmation. Stops itself (with an email)
 * when that user lost access, the ICP has no active version, or our key replaced theirs.
 */
@Injectable()
export class CampaignLeadRefillReconciler implements Reconciler {
  readonly key = 'campaign-lead-refill';
  readonly description = 'Find new leads for running campaigns with lead refill on';

  constructor(
    private readonly prisma: PrismaService,
    private readonly workspaces: WorkspaceAccessService,
    private readonly discovery: DiscoveryService,
    private readonly dataProviders: DataProviderAccess,
    private readonly stopper: LeadRefillStopper,
    private readonly jobs: LeadRunJobs,
    @InjectPinoLogger(CampaignLeadRefillReconciler.name) private readonly logger: PinoLogger,
  ) {}

  async run(): Promise<ReconcileResult> {
    const campaigns = await this.prisma.campaign.findMany({
      where: {
        status: 'ACTIVE',
        deletedAt: null,
        settings: { path: ['leadRefill', 'enabled'], equals: true },
        leadRuns: { none: { status: { in: [...OPEN_LEAD_RUN_STATUSES] } } },
      },
      orderBy: { updatedAt: 'asc' },
      take: BATCH,
      select: { id: true, workspaceId: true },
    });
    let acted = 0;
    for (const c of campaigns) {
      if (acted >= REFILL_BATCH) break;
      try {
        if (await this.consider(c.workspaceId, c.id)) acted++;
      } catch (error) {
        this.logger.warn(
          { err: error, workspaceId: c.workspaceId, campaignId: c.id },
          'Lead refill check failed; the next sweep retries',
        );
      }
    }
    return { examined: campaigns.length, acted };
  }

  /** Starts a refill for one campaign when it needs one. Returns whether something changed. */
  private async consider(workspaceId: string, campaignId: string): Promise<boolean> {
    const db = createTenantClient(this.prisma, workspaceId);
    const campaign = await db.campaign.findFirst({
      where: { id: campaignId, workspaceId, deletedAt: null },
      select: {
        status: true,
        settings: true,
        dailyCap: true,
        autonomyLevel: true,
        icp: { select: { lineageId: true } },
      },
    });
    if (!campaign) return false;
    const setting = parseLeadRefill(campaign.settings);
    if (!setting?.enabled || setting.stoppedReason) return false;
    const now = new Date();

    const [waiting, senders, open, used] = await Promise.all([
      db.campaignRecipient.count({
        where: {
          workspaceId,
          campaignId,
          status: { in: ['PENDING', 'ACTIVE'] },
          currentStepOrder: 0,
        },
      }),
      campaignSenders(db, workspaceId, campaignId, now),
      db.campaignLeadRun.count({
        where: { workspaceId, campaignId, status: { in: [...OPEN_LEAD_RUN_STATUSES] } },
      }),
      monthlyRefillUse(db, workspaceId, campaignId, now),
    ]);
    const dailyCapacity = combinedDailyCapacity(
      senders.filter((s) => s.status === 'CONNECTED').map((s) => s.dailyLimit),
      campaign.dailyCap,
    );
    const source = await this.dataProviders.forJob(db, workspaceId);
    const credentialSource = source?.source ?? 'PLATFORM';
    const decision = decideRefill({
      setting,
      campaignStatus: campaign.status,
      openRun: open > 0,
      waiting,
      dailyCapacity,
      usedThisMonth: used,
      perLead: creditsPerLead({ credentialSource, autonomyLevel: campaign.autonomyLevel }),
    });
    if (!decision.refill) return false;

    // Our key replaced theirs since refill was turned on: each lead now costs more.
    if (setting.credentialSource === 'BYOK' && credentialSource === 'PLATFORM') {
      return this.stopper.stop(workspaceId, campaignId, 'CREDENTIAL_SOURCE_CHANGED', META);
    }
    const access = await this.actor(setting.enabledByUserId, workspaceId);
    if (!access) return this.stopper.stop(workspaceId, campaignId, 'ACTOR_NO_ACCESS', META);
    const icp = await db.icp.findFirst({
      where: { workspaceId, lineageId: campaign.icp.lineageId, status: 'ACTIVE', deletedAt: null },
      select: { id: true },
    });
    if (!icp) return this.stopper.stop(workspaceId, campaignId, 'NO_ACTIVE_ICP', META);
    // One discovery per ICP at a time: wait for the other one.
    const busy = await db.discoveryRun.count({
      where: { workspaceId, icpId: icp.id, status: { in: ['QUEUED', 'RUNNING'] } },
    });
    if (busy > 0) return false;

    return this.start(access, campaignId, icp.id, setting.tiers, decision);
  }

  private async start(
    access: WorkspaceAccess,
    campaignId: string,
    icpId: string,
    tiers: string[],
    decision: { maxContacts: number; creditBudget: number },
  ): Promise<boolean> {
    const workspaceId = access.workspaceId;
    let discoveryRunId: string | null = null;
    try {
      const planned = await this.discovery.create(access, { icpId }, META);
      discoveryRunId = planned.id;
      const size = sizeRefillPlan(decision.maxContacts, planned.plan.contactsPerCompany);
      await this.discovery.update(access, planned.id, { plan: { ...planned.plan, ...size } });
    } catch (error) {
      if (discoveryRunId) await this.discovery.cancel(access, discoveryRunId, META).catch(() => {});
      if (transient(error)) return false;
      this.logger.warn(
        { err: error, workspaceId, campaignId },
        'Lead refill could not plan a search',
      );
      return this.stopper.stop(workspaceId, campaignId, 'RUN_FAILED', META);
    }

    // The run row first, so the `discovery_run.finished` listener finds it.
    let leadRunId: string;
    try {
      const run = await access.db.campaignLeadRun.create({
        data: {
          workspaceId,
          campaignId,
          kind: 'REFILL',
          discoveryRunId,
          actorUserId: access.userId,
          tiers,
          creditBudget: decision.creditBudget,
        },
        select: { id: true },
      });
      leadRunId = run.id;
    } catch (error) {
      // Another refill or Quick start got there first (one open run per campaign).
      await this.discovery.cancel(access, discoveryRunId, META).catch(() => {});
      if (isUniqueViolation(error)) return false;
      throw error;
    }
    try {
      await this.discovery.start(access, discoveryRunId, { confirmed: true }, META);
    } catch (error) {
      await this.discovery.cancel(access, discoveryRunId, META).catch(() => {});
      // Nothing was spent: the budget does not count against the month.
      await access.db.campaignLeadRun.updateMany({
        where: { id: leadRunId, workspaceId, status: 'FINDING' },
        data: {
          status: 'FAILED',
          failureCode: 'START_FAILED',
          creditBudget: 0,
          finishedAt: new Date(),
        },
      });
      if (transient(error)) return true;
      const reason =
        error instanceof DomainError && error.extensions?.reason === 'CREDENTIAL_SOURCE_CHANGED'
          ? 'CREDENTIAL_SOURCE_CHANGED'
          : 'RUN_FAILED';
      this.logger.warn({ err: error, workspaceId, campaignId }, 'Lead refill could not start');
      await this.stopper.stop(workspaceId, campaignId, reason, { ...META, leadRunId });
      return true;
    }
    this.logger.info(
      { workspaceId, campaignId, leadRunId, discoveryRunId, budget: decision.creditBudget },
      'Lead refill started',
    );
    await this.jobs.enqueue({
      workspaceId,
      leadRunId,
      actorUserId: access.userId,
      requestId: 'lead-refill',
      trigger: 'start',
    });
    return true;
  }

  /** The user who turned refill on, still a member who may find leads, add them and draft. */
  private async actor(userId: string | null, workspaceId: string): Promise<WorkspaceAccess | null> {
    if (!userId) return null;
    try {
      const access = await this.workspaces.forUser(userId, workspaceId);
      const ok =
        access.can('prospects.discover') &&
        access.can('campaigns.edit') &&
        access.can('drafts.generate');
      return ok ? access : null;
    } catch {
      return null;
    }
  }
}

/** Credits this UTC month's refills of a campaign budgeted (a refill that never started: 0). */
export async function monthlyRefillUse(
  db: Pick<TenantClient, 'campaignLeadRun'>,
  workspaceId: string,
  campaignId: string,
  now: Date,
): Promise<number> {
  const sum = await db.campaignLeadRun.aggregate({
    where: { workspaceId, campaignId, kind: 'REFILL', createdAt: { gte: refillMonthStart(now) } },
    _sum: { creditBudget: true },
  });
  return sum._sum.creditBudget ?? 0;
}

/** Errors worth retrying at the next sweep rather than turning refill off. */
function transient(error: unknown): boolean {
  if (!(error instanceof DomainError)) return true;
  return (
    error.code === 'RATE_LIMITED' ||
    error.code === 'PROVIDER_ERROR' ||
    error.code === 'SERVICE_UNAVAILABLE' ||
    (error.code === 'CONFLICT' && error.extensions?.reason !== 'CREDENTIAL_SOURCE_CHANGED')
  );
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'P2002'
  );
}
