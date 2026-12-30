import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import { parseWorkspaceSettings } from '../../../tenancy/workspace-settings.js';
import { AuditService } from '../../audit/index.js';
import { UsageAlerts } from '../../billing/index.js';
import { startOfUtcDay } from '../../billing/domain/index.js';
import { evaluateCountryPolicy, workspaceCountryPolicy } from '../../compliance/index.js';
import type {
  AfterCommit,
  OutboundBounce,
  OutboundFailure,
  OutboundPlan,
  OutboundRecord,
  OutboundRef,
  OutboundSource,
  SendBlock,
} from '../../email-engine/index.js';
import { effectiveDailyLimit, parseRampUp } from '../../mailboxes/index.js';
import { Notifier } from '../../notifications/index.js';
import { VerificationService } from '../../verification/index.js';
import {
  addDays,
  BOUNCE_THRESHOLD,
  bounceThresholdExceeded,
  catchAllDailyCap,
  enrollmentTransition,
  inSendWindow,
  jitter,
  recipientTimezone,
  sendWindowOf,
  startOfNextUtcDay,
  WAKE_JITTER_MS,
} from '../domain/index.js';
import { pauseCampaignForReason, type SystemPauseReason } from './campaign-guards.js';
import { draftContentHash } from './draft-generation.runner.js';

const MINUTE = 60_000;
/** Held sends are looked at again after this long (SendPolicy blocks that need a person). */
const HOLD_MS = 60 * MINUTE;
/** A kill switch is looked at again sooner: a Super Admin may clear it any time (SA-03). */
const KILL_SWITCH_HOLD_MS = 15 * MINUTE;
/** SND-06 AC1: a soft bounce is retried once, a day later. */
const SOFT_BOUNCE_RETRY_MS = 24 * 60 * MINUTE;
const LIVE_DRAFT = ['PENDING_GENERATION', 'NEEDS_REVIEW', 'APPROVED', 'GENERATION_FAILED'] as const;
const NOTIFY_ROLES = ['OWNER', 'ADMIN'];
const DRAFT_HOLD_MS = 15 * MINUTE;
const TRANSIENT_HOLD_MS = 15 * MINUTE;
/** A stale address waits for its new check; without auto-verify it is looked at every 6 h. */
const REVERIFY_HOLD_MS = 30 * MINUTE;
const STALE_HOLD_MS = 6 * 60 * MINUTE;

/** The SendPolicy block as stored in `campaign_recipients.last_block_reason`. */
export function blockReasonCode(block: SendBlock): string {
  return [block.check, block.reason, block.detail].filter(Boolean).join(':');
}

/**
 * The campaign side of a send (SND-01 to SND-03, ADR-0060): what to send for a recipient's step,
 * SendPolicy's campaign facts, and the actions after a block, a send or a failure (07 §4.1 table).
 * A suspended workspace pauses the campaign until its standing changes (ADR-0062); a kill switch,
 * an incomplete footer, a missing approval or draft hold the send and look again later.
 * Bounces (SND-06, ADR-0062) end the lead, retry a soft bounce once, and auto-pause the campaign
 * when its recent sends bounce too much.
 */
@Injectable()
export class CampaignSendSource implements OutboundSource {
  constructor(
    private readonly prisma: PrismaService,
    private readonly verification: VerificationService,
    private readonly audit: AuditService,
    private readonly notifier: Notifier,
    private readonly usageAlerts: UsageAlerts,
    @InjectPinoLogger(CampaignSendSource.name) private readonly logger: PinoLogger,
  ) {}

  /** Jitter source; tests replace it. */
  rand: () => number = Math.random;

  async load(tx: TenantTx, ref: OutboundRef, now: Date): Promise<OutboundPlan | null> {
    const { workspaceId, recipientId } = ref;
    await tx.$queryRaw`SELECT id FROM campaign_recipients WHERE id = ${recipientId}::uuid AND workspace_id = ${workspaceId}::uuid FOR UPDATE`;
    const r = await tx.campaignRecipient.findFirst({
      where: { id: recipientId, workspaceId },
      select: {
        id: true,
        status: true,
        campaignId: true,
        contactId: true,
        conversationId: true,
        inboxConnectionId: true,
        currentStepOrder: true,
        scheduledSendAt: true,
        enrolledAt: true,
        campaign: {
          select: {
            status: true,
            deletedAt: true,
            sendWindow: true,
            timezoneMode: true,
            timezone: true,
            allowCatchAll: true,
            dailyCap: true,
            createdByUserId: true,
            approvedByUserId: true,
            approvedAt: true,
          },
        },
        contact: {
          select: {
            email: true,
            emailStatus: true,
            emailVerifiedAt: true,
            country: true,
            timezone: true,
            lawfulBasis: true,
            status: true,
            deletedAt: true,
          },
        },
      },
    });
    // Not scheduled (any more): a stale or replayed job.
    if (!r?.scheduledSendAt || !r.inboxConnectionId || !r.contact.email) return null;
    const step = await tx.campaignStep.findFirst({
      where: { id: ref.stepId, workspaceId, campaignId: r.campaignId },
      select: { id: true, stepOrder: true, threadMode: true },
    });
    if (!step || step.stepOrder !== r.currentStepOrder + 1) return null;
    const draft = await tx.messageDraft.findFirst({
      where: {
        workspaceId,
        recipientId,
        stepId: step.id,
        status: { in: ['APPROVED', 'NEEDS_REVIEW', 'PENDING_GENERATION'] },
      },
      select: {
        id: true,
        status: true,
        subject: true,
        bodyText: true,
        contentHash: true,
        factIds: true,
      },
    });
    if (!draft) return null;

    // `workspaces` is not tenant-scoped: the system client reads it (ADR-0033).
    const workspace = await this.prisma.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: { settings: true, defaultTimezone: true },
    });
    const settings = parseWorkspaceSettings(workspace.settings);
    const campaign = r.campaign;
    const contact = r.contact;

    const replied =
      r.status === 'REPLIED' ||
      (await tx.message.count({
        where: {
          workspaceId,
          direction: 'INBOUND',
          createdAt: { gte: r.enrolledAt },
          AND: [
            {
              OR: [
                { contactId: r.contactId },
                ...(r.conversationId ? [{ conversationId: r.conversationId }] : []),
              ],
            },
            // Bounces, out-of-office and other auto-replies never count as a reply (ADR-0063).
            // A NULL kind is a row stored before inbox sync and still counts.
            { OR: [{ inboundKind: { in: ['REPLY', 'UNSUBSCRIBE'] } }, { inboundKind: null }] },
          ],
        },
      })) > 0;

    const factsPresent =
      draft.factIds.length === 0 ||
      (await tx.researchFact.count({ where: { workspaceId, id: { in: draft.factIds } } })) ===
        new Set(draft.factIds).size;

    let catchAllCapReached = false;
    if (contact.emailStatus === 'CATCH_ALL' && campaign.allowCatchAll) {
      const sentToday = await tx.message.count({
        where: {
          workspaceId,
          direction: 'OUTBOUND',
          status: { not: 'FAILED' },
          createdAt: { gte: startOfUtcDay(now) },
          recipient: { campaignId: r.campaignId },
          contact: { emailStatus: 'CATCH_ALL' },
        },
      });
      catchAllCapReached =
        sentToday >=
        catchAllDailyCap(
          await this.dailyVolume(tx, workspaceId, r.campaignId, campaign.dailyCap, now),
        );
    }

    let approval = { required: false, satisfied: true };
    if (settings.launchRequiresApproval && campaign.createdByUserId) {
      const creator = await tx.workspaceMember.findFirst({
        where: { workspaceId, userId: campaign.createdByUserId },
        select: { roleKey: true },
      });
      if (creator?.roleKey === 'MEMBER') {
        approval = {
          required: true,
          satisfied:
            campaign.approvedAt !== null &&
            campaign.approvedByUserId !== null &&
            campaign.approvedByUserId !== campaign.createdByUserId,
        };
      }
    }

    const tz = recipientTimezone({
      mode: campaign.timezoneMode,
      campaignTimezone: campaign.timezone,
      contactTimezone: contact.timezone,
      workspaceTimezone: workspace.defaultTimezone,
    });

    return {
      workspaceId,
      campaignId: r.campaignId,
      recipientId,
      stepId: step.id,
      stepOrder: step.stepOrder,
      draftId: draft.id,
      contactId: r.contactId,
      mailboxId: r.inboxConnectionId,
      to: r.contact.email,
      subject: draft.subject,
      bodyText: draft.bodyText,
      threadMode: step.stepOrder === 1 ? 'NEW_THREAD' : step.threadMode,
      facts: {
        campaignActive: campaign.status === 'ACTIVE' && campaign.deletedAt === null,
        enrollmentActive:
          r.status === 'ACTIVE' && contact.status === 'ACTIVE' && contact.deletedAt === null,
        replied,
        countryPolicy: evaluateCountryPolicy(
          { country: contact.country, lawfulBasis: contact.lawfulBasis },
          workspaceCountryPolicy(settings),
        ).status,
        draft: {
          approved: draft.status === 'APPROVED',
          contentUnchanged: draft.contentHash === draftContentHash(draft.subject, draft.bodyText),
          factsPresent,
        },
        approval,
        email: {
          status: contact.emailStatus,
          verifiedAt: contact.emailVerifiedAt,
          allowCatchAll: campaign.allowCatchAll,
          catchAllCapReached,
        },
        inWindow: inSendWindow(now, sendWindowOf(campaign.sendWindow), tz),
      },
    };
  }

  async onBlocked(
    tx: TenantTx,
    plan: OutboundPlan,
    block: SendBlock,
    now: Date,
  ): Promise<AfterCommit | null> {
    const { workspaceId } = plan;
    const later = (ms: number) => new Date(now.getTime() + ms);
    const tomorrow = () =>
      new Date(startOfNextUtcDay(now).getTime() + jitter(WAKE_JITTER_MS, this.rand));
    const record = {
      lastBlockReason: blockReasonCode(block),
      lastBlockAt: now,
      scheduledSendAt: null,
    };
    const hold = (until: Date | null) =>
      tx.campaignRecipient.updateMany({
        where: { id: plan.recipientId, workspaceId },
        data: { ...record, ...(until ? { nextActionAt: until } : {}) },
      });
    const end = (event: 'REPLY' | 'STOP', stopReason: string | null) =>
      tx.campaignRecipient.updateMany({
        where: { id: plan.recipientId, workspaceId, status: { in: ['ACTIVE', 'PAUSED'] } },
        data: {
          ...record,
          status: enrollmentTransition('ACTIVE', { type: event })!,
          stopReason,
          nextActionAt: null,
        },
      });

    switch (block.reason) {
      case 'NOT_ACTIVE':
        await hold(null);
        return null;
      case 'REPLIED':
        await end('REPLY', null);
        return null;
      case 'SUPPRESSED':
        await end('STOP', 'suppressed');
        return null;
      case 'COUNTRY_POLICY':
        await end('STOP', 'country_policy');
        return null;
      case 'EMAIL_NOT_SENDABLE': {
        if (block.detail === 'CATCH_ALL_CAP') {
          await hold(tomorrow());
          return null;
        }
        if (block.detail !== 'STALE') {
          await end('STOP', 'email_not_sendable');
          return null;
        }
        // Owner decision 2026-12-09: re-verify (auto-verify on), then send; the next attempt
        // stops the lead when the new result isn't sendable.
        const ws = await this.prisma.workspace.findUniqueOrThrow({
          where: { id: workspaceId },
          select: { settings: true },
        });
        if (!parseWorkspaceSettings(ws.settings).autoVerify) {
          await hold(later(STALE_HOLD_MS));
          return null;
        }
        await hold(later(REVERIFY_HOLD_MS));
        return async () => {
          const queued = await this.verification.ensureFresh(workspaceId, [plan.contactId], null);
          this.logger.info(
            { workspaceId, recipientId: plan.recipientId, queued },
            'campaign.send_reverify_requested',
          );
        };
      }
      case 'MAILBOX_CAPACITY':
        await hold(
          block.detail === 'DAILY_CAP'
            ? tomorrow()
            : block.detail === 'OUTSIDE_WINDOW'
              ? now // the tick moves it to the next window opening
              : later(HOLD_MS),
        );
        return null;
      case 'TRIAL_LIMIT':
        if (block.detail === 'DAY') {
          await hold(tomorrow());
          return null;
        }
        await hold(now);
        return this.pauseAtEmailLimit(tx, workspaceId, plan.campaignId);
      case 'EMAIL_LIMIT_REACHED':
        await hold(now);
        return this.pauseAtEmailLimit(tx, workspaceId, plan.campaignId);
      case 'DRAFT_NOT_APPROVED':
        await hold(later(DRAFT_HOLD_MS));
        return null;
      case 'WORKSPACE_BLOCKED':
        if (block.detail === 'SUSPENDED') {
          // SA-02: paused until the standing changes; `campaign-auto-pause-resume` resumes it.
          await hold(now);
          await this.systemPause(tx, workspaceId, plan.campaignId, 'WORKSPACE_SUSPENDED');
          return null;
        }
        if (block.detail === 'UNPAID') {
          await hold(now);
          await this.systemPause(tx, workspaceId, plan.campaignId, 'PAST_DUE');
          return null;
        }
        await hold(later(HOLD_MS));
        return null;
      case 'KILL_SWITCH':
        await hold(later(KILL_SWITCH_HOLD_MS));
        return null;
      case 'FOOTER_INCOMPLETE':
      case 'APPROVAL_MISSING':
        await hold(later(HOLD_MS));
        return null;
    }
  }

  /**
   * SND-06: a hard bounce ends the lead (and may auto-pause the campaign); a first soft bounce
   * sends the same step once more a day later; a second one stops the lead.
   */
  async onBounce(
    tx: TenantTx,
    record: OutboundRecord,
    bounce: OutboundBounce,
    now: Date,
  ): Promise<AfterCommit | null> {
    const { workspaceId, recipientId } = record;
    const r = await tx.campaignRecipient.findFirst({
      where: { id: recipientId, workspaceId },
      select: { status: true, campaignId: true, currentStepOrder: true },
    });
    if (!r) return null;
    const base = { scheduledSendAt: null, lastBlockAt: now };

    if (bounce.kind === 'SOFT_RETRY') {
      const step = await tx.campaignStep.findFirst({
        where: { id: record.stepId, workspaceId },
        select: { stepOrder: true },
      });
      // Only while this step is still the lead's latest: a later step already went out otherwise.
      if (!step || r.status !== 'ACTIVE' || r.currentStepOrder !== step.stepOrder) return null;
      if (record.draftId) {
        await tx.messageDraft.updateMany({
          where: { id: record.draftId, workspaceId, status: 'SENT' },
          data: { status: 'APPROVED' },
        });
      }
      await tx.campaignRecipient.updateMany({
        where: { id: recipientId, workspaceId, status: 'ACTIVE' },
        data: {
          ...base,
          currentStepOrder: step.stepOrder - 1,
          nextActionAt: new Date(now.getTime() + SOFT_BOUNCE_RETRY_MS),
          lastBlockReason: 'SOFT_BOUNCE_RETRY',
        },
      });
      return null;
    }

    const next = enrollmentTransition(r.status, {
      type: bounce.kind === 'HARD' ? 'HARD_BOUNCE' : 'STOP',
    });
    if (next) {
      await tx.campaignRecipient.updateMany({
        where: { id: recipientId, workspaceId, status: r.status },
        data: {
          ...base,
          status: next,
          nextActionAt: null,
          completedAt: now,
          lastBlockReason: bounce.kind === 'HARD' ? 'HARD_BOUNCE' : 'SOFT_BOUNCE_FAILED',
          ...(bounce.kind === 'HARD' ? {} : { stopReason: 'soft_bounce_failed' }),
        },
      });
      await tx.messageDraft.updateMany({
        where: { workspaceId, recipientId, status: { in: [...LIVE_DRAFT] } },
        data: { status: 'SUPERSEDED', rowVersion: { increment: 1 } },
      });
    }
    if (bounce.kind !== 'HARD') return null;
    return this.checkBounceThreshold(tx, workspaceId, r.campaignId);
  }

  async onSent(tx: TenantTx, record: OutboundRecord, sentAt: Date): Promise<void> {
    const { workspaceId, recipientId } = record;
    if (record.draftId) {
      await tx.messageDraft.updateMany({
        where: { id: record.draftId, workspaceId, status: 'APPROVED' },
        data: { status: 'SENT' },
      });
    }
    const r = await tx.campaignRecipient.findFirst({
      where: { id: recipientId, workspaceId },
      select: {
        status: true,
        campaignId: true,
        currentStepOrder: true,
        campaign: { select: { timezoneMode: true, timezone: true } },
        contact: { select: { timezone: true } },
      },
    });
    const step = await tx.campaignStep.findFirst({
      where: { id: record.stepId, workspaceId },
      select: { stepOrder: true },
    });
    if (!r || !step) return;
    const progress = {
      currentStepOrder: Math.max(r.currentStepOrder, step.stepOrder),
      lastSentAt: sentAt,
      scheduledSendAt: null,
      lastBlockReason: null,
      lastBlockAt: null,
      conversationId: record.conversationId,
    };
    if (r.status !== 'ACTIVE') {
      // Paused or stopped while the message was going out: record the step, nothing more.
      await tx.campaignRecipient.updateMany({
        where: { id: recipientId, workspaceId },
        data: progress,
      });
      return;
    }
    const next = await tx.campaignStep.findFirst({
      where: { workspaceId, campaignId: r.campaignId, stepOrder: step.stepOrder + 1 },
      select: { delayDays: true, businessDaysOnly: true },
    });
    if (!next) {
      await tx.campaignRecipient.updateMany({
        where: { id: recipientId, workspaceId, status: 'ACTIVE' },
        data: {
          ...progress,
          status: enrollmentTransition('ACTIVE', { type: 'STEP_SENT', last: true })!,
          nextActionAt: null,
          completedAt: sentAt,
        },
      });
      return;
    }
    const ws = await this.prisma.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: { defaultTimezone: true },
    });
    const tz = recipientTimezone({
      mode: r.campaign.timezoneMode,
      campaignTimezone: r.campaign.timezone,
      contactTimezone: r.contact.timezone,
      workspaceTimezone: ws.defaultTimezone,
    });
    await tx.campaignRecipient.updateMany({
      where: { id: recipientId, workspaceId, status: 'ACTIVE' },
      data: {
        ...progress,
        nextActionAt: addDays(sentAt, next.delayDays, tz, next.businessDaysOnly),
      },
    });
  }

  async onFailed(
    tx: TenantTx,
    record: OutboundRecord,
    failure: OutboundFailure,
    now: Date,
  ): Promise<void> {
    const { workspaceId, recipientId } = record;
    const base = {
      scheduledSendAt: null,
      lastBlockReason: `SEND_${failure.class}:${failure.code}`.slice(0, 120),
      lastBlockAt: now,
    };
    // A synchronous hard bounce goes through onBounce (BounceProcessor), not here.
    switch (failure.class) {
      case 'PERMANENT':
        await tx.campaignRecipient.updateMany({
          where: { id: recipientId, workspaceId, status: { in: ['ACTIVE', 'PAUSED'] } },
          data: {
            ...base,
            status: enrollmentTransition('ACTIVE', { type: 'STOP' })!,
            stopReason: 'send_failed',
            nextActionAt: null,
          },
        });
        return;
      case 'AUTH':
      case 'THROTTLE':
        // The mailbox is now disconnected or paused; the tick holds its leads until it is back.
        await tx.campaignRecipient.updateMany({
          where: { id: recipientId, workspaceId },
          data: { ...base, nextActionAt: new Date(now.getTime() + HOLD_MS) },
        });
        return;
      default:
        await tx.campaignRecipient.updateMany({
          where: { id: recipientId, workspaceId },
          data: { ...base, nextActionAt: new Date(now.getTime() + TRANSIENT_HOLD_MS) },
        });
    }
  }

  /**
   * SP-11, trial total and suspension pauses; they resume by themselves when the cause clears
   * (`campaign-auto-pause-resume`). Audited as a system action.
   */
  /** No emails left in the plan: pause until there is room, and tell the Owner after commit. */
  private async pauseAtEmailLimit(
    tx: TenantTx,
    workspaceId: string,
    campaignId: string,
  ): Promise<AfterCommit | null> {
    if (!(await this.systemPause(tx, workspaceId, campaignId, 'EMAIL_LIMIT_REACHED'))) return null;
    return () => this.usageAlerts.emailsReached(workspaceId);
  }

  private async systemPause(
    tx: TenantTx,
    workspaceId: string,
    campaignId: string,
    reason: SystemPauseReason,
  ): Promise<boolean> {
    const paused = await pauseCampaignForReason(tx, workspaceId, campaignId, reason);
    if (!paused) return false;
    await this.audit.record(
      {
        action: 'campaign.auto_paused',
        workspaceId,
        actorUserId: null,
        targetType: 'campaign',
        targetId: campaignId,
        metadata: { reason },
      },
      {},
      tx,
    );
    this.logger.info({ workspaceId, campaignId, reason }, 'campaign.auto_paused');
    return true;
  }

  /**
   * SND-06 AC2 (owner decision 2026-12-11): hard bounces above 3% of the last 100 delivery
   * attempts (from 20), or 4 among them, pause the campaign. Owners, Admins and the creator are
   * told after commit. Never resumes by itself.
   */
  private async checkBounceThreshold(
    tx: TenantTx,
    workspaceId: string,
    campaignId: string,
  ): Promise<AfterCommit | null> {
    const [window] = await tx.$queryRaw<Array<{ sends: number; hard: number }>>`
      SELECT count(*)::int AS sends, count(*) FILTER (WHERE t.bounce_type = 'HARD')::int AS hard
      FROM (
        SELECT m.bounce_type
        FROM messages m
        JOIN campaign_recipients r ON r.id = m.recipient_id AND r.workspace_id = m.workspace_id
        WHERE m.workspace_id = ${workspaceId}::uuid
          AND r.campaign_id = ${campaignId}::uuid
          AND m.direction = 'OUTBOUND'
          AND (m.status = 'SENT' OR m.bounce_type = 'HARD')
        ORDER BY m.created_at DESC
        LIMIT ${BOUNCE_THRESHOLD.window}
      ) t`;
    if (!window || !bounceThresholdExceeded({ sends: window.sends, hardBounces: window.hard })) {
      return null;
    }
    const paused = await this.systemPause(tx, workspaceId, campaignId, 'BOUNCE_THRESHOLD');
    if (!paused) return null;
    return async () => {
      const campaign = await this.prisma.campaign.findFirst({
        where: { id: campaignId, workspaceId },
        select: { createdByUserId: true },
      });
      const members = await this.prisma.workspaceMember.findMany({
        where: { workspaceId, roleKey: { in: NOTIFY_ROLES }, user: { deletedAt: null } },
        select: { userId: true },
      });
      const userIds = new Set(members.map((m) => m.userId));
      if (campaign?.createdByUserId) userIds.add(campaign.createdByUserId);
      await this.notifier.notify({
        workspaceId,
        type: 'campaign.auto_paused',
        userIds,
        refs: { campaignId, code: 'BOUNCE_THRESHOLD' },
      });
    };
  }

  /** The campaign's daily volume: its cap, or its senders' combined effective limits. */
  private async dailyVolume(
    tx: TenantTx,
    workspaceId: string,
    campaignId: string,
    dailyCap: number | null,
    now: Date,
  ): Promise<number> {
    const senders = await tx.campaignMailbox.findMany({
      where: { workspaceId, campaignId },
      select: { inboxConnection: { select: { dailyLimit: true, rampUp: true } } },
    });
    const sum = senders.reduce(
      (s, m) =>
        s +
        effectiveDailyLimit(
          m.inboxConnection.dailyLimit,
          parseRampUp(m.inboxConnection.rampUp),
          now,
        ).limit,
      0,
    );
    return dailyCap === null ? sum : Math.min(sum, dailyCap);
  }
}
