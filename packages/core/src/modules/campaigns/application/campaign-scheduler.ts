import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { KillSwitches } from '../../../platform/kill-switches/kill-switches.js';
import { valkeyKey } from '../../../queue/jobs.js';
import { REDIS } from '../../../redis/redis.module.js';
import { createTenantClient, type TenantTx } from '../../../tenancy/tenant-client.js';
import { EmailAllowance, UsageAlerts } from '../../billing/index.js';
import { paymentBlocks, startOfUtcDay } from '../../billing/domain/index.js';
import { lockSendingMailbox, reserveMailboxSlot, standingDailyCap } from '../../mailboxes/index.js';
import {
  campaignTransition,
  distributeByCapacity,
  DUE_LOOKAHEAD_MS,
  enrollmentTransition,
  planSend,
  recipientTimezone,
  sendWindowOf,
} from '../domain/index.js';
import { type ScheduledSend, SendJobs } from '../infrastructure/send-jobs.js';
import { pauseCampaignForReason } from './campaign-guards.js';
import { campaignSenders } from './campaign-senders.js';

const MINUTE = 60_000;
const LOCK_TTL_MS = 55_000;
/** Bounded work per tick (06 §2): the rest waits for the next minute. */
const DUE_BATCH = 500;
const PER_WORKSPACE = 100;
const ACTIVATE_BATCH = 500;
const CAMPAIGN_BATCH = 100;
const DRAFT_HOLD_MS = 15 * MINUTE;
const MAILBOX_HOLD_MS = 60 * MINUTE;
/** A workspace or mailbox kill switch (SA-03): look again a little later. */
const KILL_SWITCH_HOLD_MS = 15 * MINUTE;

const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

export interface TickReport {
  skipped?: 'SENDING_OFF' | 'LOCKED';
  started: number;
  resumed: number;
  activated: number;
  scheduled: number;
  completed: number;
}

const EMPTY: Omit<TickReport, 'skipped'> = {
  started: 0,
  resumed: 0,
  activated: 0,
  scheduled: 0,
  completed: 0,
};

/**
 * `campaign.schedule-tick` (SND-01, 06 §2, ADR-0060), every minute on `campaign-scheduler`:
 * 1. Scheduled campaigns whose start has come become Active; out-of-office leads whose
 *    return date has come resume (SND-04, ADR-0063);
 * 2. pending leads of Active campaigns are activated with a sticky sender (CAM-07);
 * 3. due leads get a slot on their mailbox (window, caps, spacing) and an `email.send` job,
 *    enqueued after commit;
 * 4. Active campaigns without live leads complete.
 * Single-flight (a Valkey lock) and `SKIP LOCKED` on recipients, so two ticks never schedule the
 * same lead. Does nothing while outreach sending is off (OUTREACH_SENDING, owner decision
 * 2026-12-09) or the platform sending kill switch is on; leads of a workspace or mailbox whose
 * switch is on are held, a suspended workspace's campaigns pause, and RESTRICTED halves each
 * mailbox's daily cap (SA-02/03, ADR-0062).
 */
@Injectable()
export class CampaignScheduler {
  /** Jitter source; tests replace it. */
  rand: () => number = Math.random;

  constructor(
    private readonly prisma: PrismaService,
    private readonly allowance: EmailAllowance,
    private readonly usageAlerts: UsageAlerts,
    private readonly jobs: SendJobs,
    private readonly killSwitches: KillSwitches,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
    @InjectPinoLogger(CampaignScheduler.name) private readonly logger: PinoLogger,
  ) {}

  async tick(now: Date = new Date()): Promise<TickReport> {
    if (await this.killSwitches.sendingStopped()) return { ...EMPTY, skipped: 'SENDING_OFF' };
    const lockKey = valkeyKey(this.env, 'lock', 'schedule-tick');
    const token = randomUUID();
    if ((await this.redis.set(lockKey, token, 'PX', LOCK_TTL_MS, 'NX')) !== 'OK') {
      return { ...EMPTY, skipped: 'LOCKED' };
    }
    try {
      const report = {
        started: await this.startReached(now),
        resumed: await this.resumeOutOfOffice(now),
        activated: await this.activate(now),
        scheduled: await this.scheduleDue(now),
        completed: await this.complete(),
      };
      if (
        report.started ||
        report.resumed ||
        report.activated ||
        report.scheduled ||
        report.completed
      ) {
        this.logger.info(report, 'campaign.schedule_tick');
      }
      return report;
    } finally {
      await this.redis.eval(RELEASE, 1, lockKey, token);
    }
  }

  /** 1. SCHEDULED → ACTIVE once `start_at` has passed. */
  private async startReached(now: Date): Promise<number> {
    const due = await this.prisma.campaign.findMany({
      where: { status: 'SCHEDULED', startAt: { lte: now }, deletedAt: null },
      take: CAMPAIGN_BATCH,
      select: { id: true, workspaceId: true },
    });
    const next = campaignTransition('SCHEDULED', { type: 'START_REACHED' })!;
    let n = 0;
    for (const c of due) {
      const db = createTenantClient(this.prisma, c.workspaceId);
      const { count } = await db.campaign.updateMany({
        where: { id: c.id, workspaceId: c.workspaceId, status: 'SCHEDULED' },
        data: { status: next, launchedAt: now, rowVersion: { increment: 1 } },
      });
      n += count;
    }
    return n;
  }

  /**
   * 1b. Leads paused by an out-of-office reply (the only pause with `paused_until`) resume once
   * the return date has passed, in Active campaigns only: a paused campaign resumes them later.
   * Windows and spacing still apply when they are scheduled.
   */
  private async resumeOutOfOffice(now: Date): Promise<number> {
    const due = await this.prisma.campaignRecipient.findMany({
      where: {
        status: 'PAUSED',
        pausedUntil: { lte: now },
        campaign: { status: 'ACTIVE', deletedAt: null },
      },
      orderBy: { pausedUntil: 'asc' },
      take: ACTIVATE_BATCH,
      select: { id: true, workspaceId: true },
    });
    const status = enrollmentTransition('PAUSED', { type: 'RESUME' })!;
    let n = 0;
    for (const r of due) {
      const db = createTenantClient(this.prisma, r.workspaceId);
      const { count } = await db.campaignRecipient.updateMany({
        where: {
          id: r.id,
          workspaceId: r.workspaceId,
          status: 'PAUSED',
          pausedUntil: { lte: now },
        },
        data: { status, pausedUntil: null, nextActionAt: now, scheduledSendAt: null },
      });
      n += count;
    }
    return n;
  }

  /** 2. PENDING leads of Active campaigns: sticky sender by capacity, then ACTIVE and due now. */
  private async activate(now: Date): Promise<number> {
    const pending = await this.prisma.campaignRecipient.findMany({
      where: { status: 'PENDING', campaign: { status: 'ACTIVE', deletedAt: null } },
      orderBy: { enrolledAt: 'asc' },
      take: ACTIVATE_BATCH,
      select: { id: true, workspaceId: true, campaignId: true, inboxConnectionId: true },
    });
    const byCampaign = new Map<string, typeof pending>();
    for (const r of pending) {
      const list = byCampaign.get(r.campaignId) ?? [];
      list.push(r);
      byCampaign.set(r.campaignId, list);
    }
    const status = enrollmentTransition('PENDING', { type: 'ACTIVATE' })!;
    let n = 0;
    for (const [campaignId, leads] of byCampaign) {
      const workspaceId = leads[0]!.workspaceId;
      const db = createTenantClient(this.prisma, workspaceId);
      const senders = (await campaignSenders(db, workspaceId, campaignId, now)).filter(
        (s) => s.status === 'CONNECTED',
      );
      const assigned = distributeByCapacity(
        leads.map((l) => ({ id: l.id, mailboxId: l.inboxConnectionId })),
        senders.map((s) => ({ id: s.id, weight: s.weight, available: s.dailyLimit })),
      );
      for (const lead of leads) {
        const { count } = await db.campaignRecipient.updateMany({
          where: { id: lead.id, workspaceId, status: 'PENDING' },
          data: {
            status,
            nextActionAt: now,
            inboxConnectionId: assigned.get(lead.id) ?? lead.inboxConnectionId,
          },
        });
        n += count;
      }
    }
    return n;
  }

  /** 3. Due leads: a slot and an `email.send` job each. */
  private async scheduleDue(now: Date): Promise<number> {
    const due = await this.prisma.campaignRecipient.findMany({
      where: {
        status: 'ACTIVE',
        scheduledSendAt: null,
        nextActionAt: { lte: new Date(now.getTime() + DUE_LOOKAHEAD_MS) },
        campaign: { status: 'ACTIVE', deletedAt: null },
      },
      orderBy: { nextActionAt: 'asc' },
      take: DUE_BATCH,
      select: { id: true, workspaceId: true },
    });
    const perWorkspace = new Map<string, number>();
    const sends: ScheduledSend[] = [];
    const outOfEmails = new Set<string>();
    const blocked = await this.killSwitches.sendingBlocked();
    for (const r of due) {
      const taken = perWorkspace.get(r.workspaceId) ?? 0;
      if (taken >= PER_WORKSPACE) continue;
      const db = createTenantClient(this.prisma, r.workspaceId);
      const send = await db.$transaction((tx) =>
        this.scheduleOne(tx, r.workspaceId, r.id, now, blocked),
      );
      if (send === 'EMAIL_LIMIT') outOfEmails.add(r.workspaceId);
      else if (send) {
        sends.push(send);
        perWorkspace.set(r.workspaceId, taken + 1);
      }
    }
    // After commit (rule 5); a lost enqueue is found by email-send-orphans.
    await this.jobs.enqueueMany(sends, now);
    for (const workspaceId of outOfEmails) await this.usageAlerts.emailsReached(workspaceId);
    return sends.length;
  }

  private async scheduleOne(
    tx: TenantTx,
    workspaceId: string,
    recipientId: string,
    now: Date,
    blocked: { workspaces: Set<string>; mailboxes: Set<string> },
  ): Promise<ScheduledSend | 'EMAIL_LIMIT' | null> {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM campaign_recipients
      WHERE id = ${recipientId}::uuid AND workspace_id = ${workspaceId}::uuid
        AND status = 'ACTIVE' AND scheduled_send_at IS NULL
      FOR UPDATE SKIP LOCKED`;
    if (locked.length === 0) return null;
    const r = await tx.campaignRecipient.findFirstOrThrow({
      where: { id: recipientId, workspaceId },
      select: {
        campaignId: true,
        currentStepOrder: true,
        inboxConnectionId: true,
        campaign: {
          select: {
            status: true,
            sendWindow: true,
            timezoneMode: true,
            timezone: true,
            dailyCap: true,
          },
        },
        contact: { select: { email: true, timezone: true, status: true, deletedAt: true } },
      },
    });
    if (r.campaign.status !== 'ACTIVE') return null;
    const update = (data: Prisma.CampaignRecipientUncheckedUpdateManyInput) =>
      tx.campaignRecipient.updateMany({ where: { id: recipientId, workspaceId }, data });
    const hold = (ms: number, reason: string) =>
      update({
        nextActionAt: new Date(now.getTime() + ms),
        lastBlockReason: reason,
        lastBlockAt: now,
      });

    if (blocked.workspaces.has(workspaceId)) {
      await hold(KILL_SWITCH_HOLD_MS, 'KILL_SWITCH');
      return null;
    }
    // `workspaces` is not tenant-scoped: the system client reads it (ADR-0033).
    const workspace = await this.prisma.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: {
        planKey: true,
        defaultTimezone: true,
        sendingStanding: true,
        status: true,
        subscription: { select: { gracePeriodEndsAt: true } },
      },
    });
    if (workspace.sendingStanding === 'SUSPENDED') {
      // Normally paused when the standing was set; this catches a campaign started since.
      await pauseCampaignForReason(tx, workspaceId, r.campaignId, 'WORKSPACE_SUSPENDED');
      return null;
    }
    if (paymentBlocks(workspace.status, workspace.subscription?.gracePeriodEndsAt, now)) {
      // Not paid (BIL-05): `campaign-auto-pause-resume` resumes it after the payment.
      await pauseCampaignForReason(tx, workspaceId, r.campaignId, 'PAST_DUE');
      return null;
    }

    if (!r.contact.email || r.contact.deletedAt || r.contact.status !== 'ACTIVE') {
      await update({
        status: enrollmentTransition('ACTIVE', { type: 'STOP' })!,
        stopReason: 'contact_unavailable',
        nextActionAt: null,
      });
      return null;
    }
    const step = await tx.campaignStep.findFirst({
      where: { workspaceId, campaignId: r.campaignId, stepOrder: r.currentStepOrder + 1 },
      select: { id: true },
    });
    if (!step) {
      // The sequence was shortened under this lead: it is done.
      await update({
        status: enrollmentTransition('ACTIVE', { type: 'STEP_SENT', last: true })!,
        nextActionAt: null,
        completedAt: now,
      });
      return null;
    }
    const draft = await tx.messageDraft.findFirst({
      where: { workspaceId, recipientId, stepId: step.id, status: 'APPROVED' },
      select: { id: true },
    });
    // Step 1 waits in the review queue; later steps are written 48 h ahead (owner decision 4).
    if (!draft) {
      await hold(DRAFT_HOLD_MS, 'NO_APPROVED_DRAFT');
      return null;
    }

    const mailboxId = await this.sender(tx, workspaceId, recipientId, r, now);
    if (!mailboxId) {
      await hold(MAILBOX_HOLD_MS, 'NO_CONNECTED_MAILBOX');
      return null;
    }
    const mailbox = await lockSendingMailbox(tx, workspaceId, mailboxId, now);
    if (!mailbox || mailbox.deleted || mailbox.status !== 'CONNECTED') {
      // After the first send the lead keeps its sender, so the thread stays in one mailbox.
      await hold(MAILBOX_HOLD_MS, 'MAILBOX_NOT_CONNECTED');
      return null;
    }
    if (blocked.mailboxes.has(mailbox.id)) {
      await hold(KILL_SWITCH_HOLD_MS, 'KILL_SWITCH');
      return null;
    }

    const dayStart = startOfUtcDay(now);
    const outboundToday = {
      workspaceId,
      direction: 'OUTBOUND' as const,
      status: { not: 'FAILED' as const },
      createdAt: { gte: dayStart },
    };
    const scheduled = { workspaceId, scheduledSendAt: { not: null } };
    const [mailboxSent, mailboxScheduled] = await Promise.all([
      tx.message.count({ where: { ...outboundToday, inboxConnectionId: mailbox.id } }),
      tx.campaignRecipient.count({ where: { ...scheduled, inboxConnectionId: mailbox.id } }),
    ]);
    let campaignRoom: number | null = null;
    if (r.campaign.dailyCap !== null) {
      const [sent, queued] = await Promise.all([
        tx.message.count({ where: { ...outboundToday, recipient: { campaignId: r.campaignId } } }),
        tx.campaignRecipient.count({ where: { ...scheduled, campaignId: r.campaignId } }),
      ]);
      campaignRoom = r.campaign.dailyCap - sent - queued;
    }

    const [limits, usage, workspaceScheduled] = await Promise.all([
      this.allowance.limits(tx, workspaceId, workspace.planKey, now),
      this.allowance.usage(tx, workspaceId, now),
      tx.campaignRecipient.count({ where: scheduled }),
    ]);
    const exhausted =
      (limits.total !== null && usage.total + workspaceScheduled >= limits.total) ||
      (limits.perMonth !== null && usage.month + workspaceScheduled >= limits.perMonth);
    if (exhausted) {
      if (workspaceScheduled === 0) {
        // Nothing left to send this period: pause until the allowance has room (PRD §8.3).
        const paused = await pauseCampaignForReason(
          tx,
          workspaceId,
          r.campaignId,
          'EMAIL_LIMIT_REACHED',
        );
        if (paused) return 'EMAIL_LIMIT';
      }
      return null;
    }

    const decision = planSend({
      now,
      window: sendWindowOf(r.campaign.sendWindow),
      timeZone: recipientTimezone({
        mode: r.campaign.timezoneMode,
        campaignTimezone: r.campaign.timezone,
        contactTimezone: r.contact.timezone,
        workspaceTimezone: workspace.defaultTimezone,
      }),
      nextFreeSlotAt: mailbox.nextFreeSlotAt,
      minIntervalSeconds: mailbox.minIntervalSeconds,
      mailboxRoom:
        standingDailyCap(mailbox.dailyCap, workspace.sendingStanding) -
        mailboxSent -
        mailboxScheduled,
      campaignRoom,
      dayRoom: limits.perDay === null ? null : limits.perDay - usage.today - workspaceScheduled,
      rand: this.rand,
    });
    if (decision.kind === 'WAIT') {
      await update({
        nextActionAt: decision.until,
        ...(decision.reason === 'OUTSIDE_WINDOW'
          ? {}
          : { lastBlockReason: decision.reason, lastBlockAt: now }),
      });
      return null;
    }
    await update({ scheduledSendAt: decision.slot, nextActionAt: decision.slot });
    await reserveMailboxSlot(tx, workspaceId, mailbox.id, decision.nextFreeSlotAt);
    return { workspaceId, recipientId, stepId: step.id, slot: decision.slot };
  }

  /**
   * The lead's sender: its sticky mailbox; before the first send, a connected one is picked
   * (by capacity) when it has none or its mailbox is no longer connected.
   */
  private async sender(
    tx: TenantTx,
    workspaceId: string,
    recipientId: string,
    r: { campaignId: string; currentStepOrder: number; inboxConnectionId: string | null },
    now: Date,
  ): Promise<string | null> {
    if (r.inboxConnectionId && r.currentStepOrder > 0) return r.inboxConnectionId;
    const senders = await campaignSenders(tx, workspaceId, r.campaignId, now);
    const connected = senders.filter((s) => s.status === 'CONNECTED');
    if (r.inboxConnectionId && connected.some((s) => s.id === r.inboxConnectionId)) {
      return r.inboxConnectionId;
    }
    if (connected.length === 0) return r.currentStepOrder > 0 ? r.inboxConnectionId : null;
    const pick = distributeByCapacity(
      [{ id: 'lead', mailboxId: null }],
      connected.map((s) => ({ id: s.id, weight: s.weight, available: s.dailyLimit })),
    ).get('lead');
    if (!pick) return null;
    if (pick !== r.inboxConnectionId) {
      await tx.campaignRecipient.updateMany({
        where: { id: recipientId, workspaceId, currentStepOrder: 0 },
        data: { inboxConnectionId: pick },
      });
    }
    return pick;
  }

  /** 4. Active campaigns with no live leads are done. */
  private async complete(): Promise<number> {
    const done = await this.prisma.campaign.findMany({
      where: {
        status: 'ACTIVE',
        deletedAt: null,
        recipients: { none: { status: { in: ['PENDING', 'ACTIVE', 'PAUSED'] } } },
      },
      take: CAMPAIGN_BATCH,
      select: { id: true, workspaceId: true },
    });
    const next = campaignTransition('ACTIVE', { type: 'COMPLETE' })!;
    let n = 0;
    for (const c of done) {
      const db = createTenantClient(this.prisma, c.workspaceId);
      const { count } = await db.campaign.updateMany({
        where: { id: c.id, workspaceId: c.workspaceId, status: 'ACTIVE' },
        data: { status: next, rowVersion: { increment: 1 } },
      });
      n += count;
    }
    return n;
  }
}
