import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { CREDIT_COSTS_MILLI } from '../../../platform/billing/plans.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import { CreditsService } from '../../billing/index.js';
import { LIVE_DRAFT_STATUSES } from '../domain/index.js';
import { DraftJobs } from '../infrastructure/draft-jobs.js';
import { DraftGenerationRunner } from './draft-generation.runner.js';

const MINUTE = 60_000;
const STUCK_MS = 15 * MINUTE;
const GIVE_UP_MS = 2 * 60 * MINUTE;
/** Later steps are written when due within 48 h, so they land at least 24 h ahead (CAM-04 AC3). */
const DUE_AHEAD_MS = 48 * 60 * MINUTE;
const BATCH = 200;

const ref = (workspaceId: string, draftId: string) => ({
  workspaceId,
  draftId,
  actorUserId: null,
  requestId: 'reconciler',
});

/**
 * `draft-generation-stuck` (06 §9, ADR-0058): PENDING_GENERATION drafts whose job was lost are
 * re-enqueued; after 2 h they become "Couldn't generate" (any credit released). Drafts of a
 * campaign paused for credits wait for `draft-generation-resume`.
 */
@Injectable()
export class DraftGenerationStuckReconciler implements Reconciler {
  readonly key = 'draft-generation-stuck';
  readonly description = 'Re-drive or fail drafts whose generation stopped';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: DraftJobs,
    private readonly runner: DraftGenerationRunner,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = Date.now();
    const rows = await this.prisma.messageDraft.findMany({
      where: {
        status: 'PENDING_GENERATION',
        updatedAt: { lt: new Date(now - STUCK_MS) },
        recipient: { campaign: { generationPausedReason: null, deletedAt: null } },
      },
      orderBy: { updatedAt: 'asc' },
      take: BATCH,
      select: { id: true, workspaceId: true, updatedAt: true },
    });
    let acted = 0;
    const retry: Array<ReturnType<typeof ref>> = [];
    for (const row of rows) {
      if (now - row.updatedAt.getTime() >= GIVE_UP_MS) {
        await this.runner.giveUp(ref(row.workspaceId, row.id));
        acted++;
      } else retry.push(ref(row.workspaceId, row.id));
    }
    acted += await this.jobs.enqueueMany(retry, Math.floor(now / STUCK_MS));
    return { examined: rows.length, acted };
  }
}

/**
 * `draft-generation-due` (CAM-04 AC3, ADR-0058): for Active campaigns, writes the next step's
 * draft for leads whose next send is due within 48 h. Only steps 2 and later: a step-1 draft is
 * never written automatically, the lead waits in the review queue (owner decision 2026-12-09).
 */
@Injectable()
export class DraftGenerationDueReconciler implements Reconciler {
  readonly key = 'draft-generation-due';
  readonly description = 'Write next-step drafts for leads due within 48 hours';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: DraftJobs,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = Date.now();
    const recipients = await this.prisma.campaignRecipient.findMany({
      where: {
        status: 'ACTIVE',
        currentStepOrder: { gte: 1 },
        nextActionAt: { not: null, lte: new Date(now + DUE_AHEAD_MS) },
        campaign: { status: 'ACTIVE', deletedAt: null, generationPausedReason: null },
      },
      orderBy: { nextActionAt: 'asc' },
      take: BATCH,
      select: {
        id: true,
        workspaceId: true,
        currentStepOrder: true,
        campaign: {
          select: {
            autonomyLevel: true,
            steps: { select: { id: true, stepOrder: true } },
          },
        },
        drafts: { select: { stepId: true, status: true, version: true } },
      },
    });
    let acted = 0;
    for (const r of recipients) {
      const step = r.campaign.steps.find((s) => s.stepOrder === r.currentStepOrder + 1);
      if (!step || step.stepOrder < 2) continue;
      const forStep = r.drafts.filter((d) => d.stepId === step.id);
      if (forStep.some((d) => (LIVE_DRAFT_STATUSES as readonly string[]).includes(d.status)))
        continue;
      // A failed generation waits for a person ("Couldn't generate, retry").
      if (forStep.some((d) => d.status === 'GENERATION_FAILED')) continue;
      const db = createTenantClient(this.prisma, r.workspaceId);
      try {
        const draft = await db.messageDraft.create({
          data: {
            workspaceId: r.workspaceId,
            recipientId: r.id,
            stepId: step.id,
            version: forStep.reduce((m, d) => Math.max(m, d.version), 0) + 1,
            subject: '',
            bodyText: '',
            status: 'PENDING_GENERATION',
            origin: r.campaign.autonomyLevel === 'L0' ? 'TEMPLATE' : 'AI',
          },
          select: { id: true },
        });
        acted += await this.jobs.enqueueMany([ref(r.workspaceId, draft.id)]);
      } catch {
        // The one-live key: another sweep created it first.
      }
    }
    return { examined: recipients.length, acted };
  }
}

/**
 * `draft-generation-resume` (CAM-04 AC4): when a paused workspace has credits again, the pause
 * is cleared (an Active campaign paused for credits resumes) and pending drafts are re-enqueued.
 */
@Injectable()
export class DraftGenerationResumeReconciler implements Reconciler {
  readonly key = 'draft-generation-resume';
  readonly description = 'Resume draft generation when credits are available again';

  constructor(
    private readonly prisma: PrismaService,
    private readonly credits: CreditsService,
    private readonly jobs: DraftJobs,
  ) {}

  async run(): Promise<ReconcileResult> {
    const paused = await this.prisma.campaign.findMany({
      where: { generationPausedReason: 'OUT_OF_CREDITS', deletedAt: null },
      take: BATCH,
      select: { id: true, workspaceId: true },
    });
    let acted = 0;
    const balances = new Map<string, boolean>();
    for (const c of paused) {
      let ok = balances.get(c.workspaceId);
      if (ok === undefined) {
        const balance = await this.credits.balance(c.workspaceId);
        ok = balance.availableMillicredits >= BigInt(CREDIT_COSTS_MILLI.AI_DRAFT);
        balances.set(c.workspaceId, ok);
      }
      if (!ok) continue;
      const db = createTenantClient(this.prisma, c.workspaceId);
      const { count } = await db.campaign.updateMany({
        where: { id: c.id, workspaceId: c.workspaceId, generationPausedReason: 'OUT_OF_CREDITS' },
        data: { generationPausedReason: null, generationPausedAt: null },
      });
      if (count === 0) continue;
      await db.campaign.updateMany({
        where: {
          id: c.id,
          workspaceId: c.workspaceId,
          status: 'PAUSED',
          pausedReason: 'OUT_OF_CREDITS',
        },
        data: { status: 'ACTIVE', pausedReason: null, rowVersion: { increment: 1 } },
      });
      const pending = await db.messageDraft.findMany({
        where: {
          workspaceId: c.workspaceId,
          status: 'PENDING_GENERATION',
          recipient: { campaignId: c.id },
        },
        select: { id: true },
      });
      await this.jobs.enqueueMany(
        pending.map((d) => ref(c.workspaceId, d.id)),
        Math.floor(Date.now() / MINUTE),
      );
      acted++;
    }
    return { examined: paused.length, acted };
  }
}
