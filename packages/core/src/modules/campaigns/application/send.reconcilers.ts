import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import { EmailAllowance } from '../../billing/index.js';
import { campaignTransition } from '../domain/index.js';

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
 * `campaign-email-limit-resume` (PRD §8.3 "sequences resume automatically", ADR-0060): campaigns
 * paused because the monthly allowance or the trial's total ran out resume once there is room
 * again (a new month, an upgrade, a Super Admin override).
 */
@Injectable()
export class CampaignEmailLimitResumeReconciler implements Reconciler {
  readonly key = 'campaign-email-limit-resume';
  readonly description = 'Resume campaigns paused for the email allowance when it has room';

  constructor(
    private readonly prisma: PrismaService,
    private readonly allowance: EmailAllowance,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = new Date();
    const paused = await this.prisma.campaign.findMany({
      where: { status: 'PAUSED', pausedReason: 'EMAIL_LIMIT_REACHED', deletedAt: null },
      take: BATCH,
      select: { id: true, workspaceId: true, workspace: { select: { planKey: true } } },
    });
    const next = campaignTransition('PAUSED', { type: 'RESUME' })!;
    const room = new Map<string, boolean>();
    let acted = 0;
    for (const c of paused) {
      const db = createTenantClient(this.prisma, c.workspaceId);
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
      const { count } = await db.campaign.updateMany({
        where: {
          id: c.id,
          workspaceId: c.workspaceId,
          status: 'PAUSED',
          pausedReason: 'EMAIL_LIMIT_REACHED',
        },
        data: { status: next, pausedReason: null, rowVersion: { increment: 1 } },
      });
      acted += count;
    }
    return { examined: paused.length, acted };
  }
}
