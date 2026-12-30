import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import { EmailAllowance, paymentBlocks } from '../../billing/index.js';
import { AUTO_RESUMING_PAUSE_REASONS } from '@lga/contracts';
import { AuditService } from '../../audit/index.js';
import { campaignTransition } from '../domain/index.js';
import { CampaignSuspension } from './campaign-suspension.js';

const MINUTE = 60_000;
/** A slot this far in the past whose job never claimed it: the job was lost. */
const ORPHAN_AFTER_MS = 15 * MINUTE;
const BATCH = 200;

/**
 * `email-send-orphans` (06 §9, ADR-0060): a lead with a slot (`scheduled_send_at`) more than
 * 15 minutes in the past and no message in SENDING lost its `email.send` job (a Valkey flush, a
 * failed enqueue). The slot is cleared and the tick schedules it again; exactly-once still holds
 * because the claim checks PostgreSQL, not the queue.
 */
@Injectable()
export class EmailSendOrphansReconciler implements Reconciler {
  readonly key = 'email-send-orphans';
  readonly description = 'Reschedule sends whose job was lost';

  constructor(private readonly prisma: PrismaService) {}

  async run(): Promise<ReconcileResult> {
    const now = Date.now();
    const rows = await this.prisma.campaignRecipient.findMany({
      where: { scheduledSendAt: { lt: new Date(now - ORPHAN_AFTER_MS) } },
      orderBy: { scheduledSendAt: 'asc' },
      take: BATCH,
      select: { id: true, workspaceId: true, scheduledSendAt: true },
    });
    let acted = 0;
    for (const r of rows) {
      const db = createTenantClient(this.prisma, r.workspaceId);
      const sending = await db.message.count({
        where: { workspaceId: r.workspaceId, recipientId: r.id, status: 'SENDING' },
      });
      // A message in flight: email-send-stuck owns it.
      if (sending > 0) continue;
      const { count } = await db.campaignRecipient.updateMany({
        where: { id: r.id, workspaceId: r.workspaceId, scheduledSendAt: r.scheduledSendAt },
        data: { scheduledSendAt: null, nextActionAt: new Date(now) },
      });
      acted += count;
    }
    return { examined: rows.length, acted };
  }
}

/**
 * `campaign-auto-pause-resume` (PRD §8.3 "sequences resume automatically", SA-02; ADR-0060,
 * ADR-0062): campaigns the system paused resume once the cause is gone. EMAIL_LIMIT_REACHED
 * resumes when the allowance has room again (a new month, an upgrade, a Super Admin override);
 * WORKSPACE_SUSPENDED resumes when the workspace is no longer suspended; PAST_DUE when the plan
 * is paid (owner decision 2026-12-30). First it pauses what a missing payment stops: read-only
 * workspaces, and past due ones after their grace period (BIL-05, ADR-0069). BOUNCE_THRESHOLD and
 * MANUAL pauses never resume by themselves.
 */
@Injectable()
export class CampaignAutoPauseResumeReconciler implements Reconciler {
  readonly key = 'campaign-auto-pause-resume';
  readonly description =
    'Pause campaigns of unpaid workspaces; resume automatic pauses once the cause is gone';

  constructor(
    private readonly prisma: PrismaService,
    private readonly allowance: EmailAllowance,
    private readonly audit: AuditService,
    private readonly suspension: CampaignSuspension,
  ) {}

  /** Active campaigns of workspaces that may not send because they are not paid. */
  private async pauseUnpaid(now: Date): Promise<number> {
    const unpaid = await this.prisma.workspace.findMany({
      where: {
        campaigns: { some: { status: 'ACTIVE', deletedAt: null } },
        OR: [
          { status: 'READ_ONLY' },
          {
            status: 'PAST_DUE',
            OR: [
              { subscription: { is: null } },
              { subscription: { gracePeriodEndsAt: null } },
              { subscription: { gracePeriodEndsAt: { lte: now } } },
            ],
          },
        ],
      },
      take: BATCH,
      select: { id: true },
    });
    let n = 0;
    for (const ws of unpaid) n += await this.suspension.pauseActive(ws.id, 'PAST_DUE');
    return n;
  }

  async run(): Promise<ReconcileResult> {
    const now = new Date();
    const pausedNow = await this.pauseUnpaid(now);
    const paused = await this.prisma.campaign.findMany({
      where: {
        status: 'PAUSED',
        pausedReason: { in: [...AUTO_RESUMING_PAUSE_REASONS] },
        deletedAt: null,
      },
      take: BATCH,
      select: {
        id: true,
        workspaceId: true,
        pausedReason: true,
        workspace: {
          select: {
            planKey: true,
            sendingStanding: true,
            status: true,
            subscription: { select: { gracePeriodEndsAt: true } },
          },
        },
      },
    });
    const next = campaignTransition('PAUSED', { type: 'RESUME' })!;
    const room = new Map<string, boolean>();
    let acted = pausedNow;
    for (const c of paused) {
      // A suspended or unpaid workspace stays paused, whatever the reason.
      if (c.workspace.sendingStanding === 'SUSPENDED') continue;
      const { status, subscription } = c.workspace;
      if (paymentBlocks(status, subscription?.gracePeriodEndsAt, now)) continue;
      if (status === 'PENDING_DELETION' || status === 'CLOSED') continue;
      const db = createTenantClient(this.prisma, c.workspaceId);
      if (c.pausedReason === 'EMAIL_LIMIT_REACHED') {
        let ok = room.get(c.workspaceId);
        if (ok === undefined) {
          const check = await db.$transaction((tx) =>
            this.allowance.check(tx, c.workspaceId, c.workspace.planKey, now),
          );
          // A full day (trial 25/day) is not a reason to stay paused: the tick waits for tomorrow.
          ok = check.ok || check.limit === 'DAY';
          room.set(c.workspaceId, ok);
        }
        if (!ok) continue;
      }
      const resumed = await db.$transaction(async (tx) => {
        const { count } = await tx.campaign.updateMany({
          where: {
            id: c.id,
            workspaceId: c.workspaceId,
            status: 'PAUSED',
            pausedReason: c.pausedReason,
          },
          data: { status: next, pausedReason: null, rowVersion: { increment: 1 } },
        });
        if (count === 0) return 0;
        await this.audit.record(
          {
            action: 'campaign.auto_resumed',
            workspaceId: c.workspaceId,
            actorUserId: null,
            targetType: 'campaign',
            targetId: c.id,
            metadata: { from: c.pausedReason },
          },
          {},
          tx,
        );
        return count;
      });
      acted += resumed;
    }
    return { examined: paused.length + pausedNow, acted };
  }
}
