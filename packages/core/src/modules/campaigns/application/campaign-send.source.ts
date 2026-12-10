import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import { parseWorkspaceSettings } from '../../../tenancy/workspace-settings.js';
import { startOfUtcDay } from '../../billing/domain/index.js';
import { evaluateCountryPolicy, workspaceCountryPolicy } from '../../compliance/index.js';
import type {
  AfterCommit,
  OutboundFailure,
  OutboundPlan,
  OutboundRecord,
  OutboundRef,
  OutboundSource,
  SendBlock,
} from '../../email-engine/index.js';
import { effectiveDailyLimit, parseRampUp } from '../../mailboxes/index.js';
import { VerificationService } from '../../verification/index.js';
import {
  addDays,
  campaignTransition,
  catchAllDailyCap,
  enrollmentTransition,
  inSendWindow,
  jitter,
  recipientTimezone,
  sendWindowOf,
  startOfNextUtcDay,
  WAKE_JITTER_MS,
} from '../domain/index.js';
import { draftContentHash } from './draft-generation.runner.js';

const MINUTE = 60_000;
/** Held sends are looked at again after this long (SendPolicy blocks that need a person). */
const HOLD_MS = 60 * MINUTE;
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
 * Blocks that need a person to fix something (workspace, kill switch, footer, approval, draft)
 * hold the send rather than pause the campaign: Pause and Resume controls arrive in P3.5.
 */
@Injectable()
export class CampaignSendSource implements OutboundSource {
  constructor(
    private readonly prisma: PrismaService,
    private readonly verification: VerificationService,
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
          OR: [
            { contactId: r.contactId },
            ...(r.conversationId ? [{ conversationId: r.conversationId }] : []),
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
        await this.pauseForEmailLimit(tx, workspaceId, plan.campaignId);
        return null;
      case 'EMAIL_LIMIT_REACHED':
        await hold(now);
        await this.pauseForEmailLimit(tx, workspaceId, plan.campaignId);
        return null;
      case 'DRAFT_NOT_APPROVED':
        await hold(later(DRAFT_HOLD_MS));
        return null;
      case 'WORKSPACE_BLOCKED':
      case 'KILL_SWITCH':
      case 'FOOTER_INCOMPLETE':
      case 'APPROVAL_MISSING':
        await hold(later(HOLD_MS));
        return null;
    }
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
    switch (failure.class) {
      case 'HARD_BOUNCE':
        await tx.campaignRecipient.updateMany({
          where: { id: recipientId, workspaceId, status: { in: ['ACTIVE', 'PAUSED'] } },
          data: {
            ...base,
            status: enrollmentTransition('ACTIVE', { type: 'HARD_BOUNCE' })!,
            nextActionAt: null,
          },
        });
        return;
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

  /** SP-11 / trial total: the campaign pauses and resumes by itself (`campaign-email-limit-resume`). */
  private async pauseForEmailLimit(tx: TenantTx, workspaceId: string, campaignId: string) {
    const next = campaignTransition('ACTIVE', { type: 'PAUSE' })!;
    const { count } = await tx.campaign.updateMany({
      where: { id: campaignId, workspaceId, status: 'ACTIVE' },
      data: { status: next, pausedReason: 'EMAIL_LIMIT_REACHED', rowVersion: { increment: 1 } },
    });
    if (count) this.logger.info({ workspaceId, campaignId }, 'campaign.paused_email_limit');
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
