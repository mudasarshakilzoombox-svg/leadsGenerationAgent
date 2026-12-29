import { Inject, Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { createTenantClient, type TenantTx } from '../../../tenancy/tenant-client.js';
import { SuppressionWriter } from '../../compliance/index.js';
import { normalizeEmail } from '../../identity/domain/index.js';
import { EmailStatusWriter } from '../../verification/index.js';
import { classifyDsnStatus } from '../domain/index.js';
import {
  type AfterCommit,
  OUTBOUND_SOURCE,
  type OutboundRecord,
  type OutboundSource,
  REPLY_SOURCE,
  type ReplySource,
} from './outbound-source.js';

/** A bounce report for one of our sent messages, as parsed by inbox sync (P3.6). */
export interface DsnBounce {
  workspaceId: string;
  /** The original message's Message-ID (from the report's `text/rfc822-headers` part). */
  rfcMessageId: string;
  /** `Final-Recipient`: the address that bounced. */
  recipient: string;
  /** RFC 3463 status, e.g. `5.1.1`. */
  status: string | null;
  /** RFC 3464 action, e.g. `failed`, `delayed`. */
  action: string | null;
  /** The report's own Message-ID, for idempotency. */
  dsnMessageId: string;
  /**
   * Matched without a DSN structure (a MAILER-DAEMON text body): low confidence, never more than
   * a soft bounce (07 §7: a heuristic match never suppresses by itself).
   */
  heuristic?: boolean;
}

export type DsnOutcome = 'HARD' | 'SOFT_RETRY' | 'SOFT_FAILED' | 'IGNORED' | 'NOT_FOUND';

/** The message row a bounce applies to. */
interface BouncedMessage {
  id: string;
  status: string;
  recipientId: string | null;
  stepId: string | null;
  draftId: string | null;
  /** Set for a person's reply from the inbox (ADR-0066). */
  replyId: string | null;
  contactId: string | null;
  conversationId: string;
  inboxConnectionId: string;
  toEmails: string[];
  campaignId: string | null;
}

const messageSelect = {
  id: true,
  status: true,
  recipientId: true,
  stepId: true,
  draftId: true,
  replyId: true,
  contactId: true,
  conversationId: true,
  inboxConnectionId: true,
  toEmails: true,
  recipient: { select: { campaignId: true } },
} as const;

/**
 * The one place a bounce is applied (PRD SND-06, 07 §7, ADR-0062), for both sources:
 * - a synchronous rejection at send (SMTP 5.1.x), from the OutboundSender's finish transaction;
 * - a delivery status notification, through `recordDsn` (called by inbox sync, P3.6).
 * Hard: BOUNCED event, the address suppressed (HARD_BOUNCE), the contact INVALID, the lead
 * ended, and the campaign's bounce threshold checked. Soft: the step is sent once more a day
 * later; a second soft bounce for it stops the lead. Deterministic code only (15 §6).
 * A bounced reply from the inbox suppresses the address in the same way, is shown as not
 * delivered and is never sent again by itself; it writes no campaign event (ADR-0066).
 */
@Injectable()
export class BounceProcessor {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(OUTBOUND_SOURCE) private readonly source: OutboundSource,
    @Inject(REPLY_SOURCE) private readonly replies: ReplySource,
    private readonly suppression: SuppressionWriter,
    private readonly emailStatus: EmailStatusWriter,
    @InjectPinoLogger(BounceProcessor.name) private readonly logger: PinoLogger,
  ) {}

  /**
   * A hard bounce inside the caller's transaction. The message is already FAILED (synchronous)
   * or still SENT (a later DSN); either way it is marked `bounce_type = HARD`.
   */
  async applyHard(
    tx: TenantTx,
    workspaceId: string,
    message: BouncedMessage,
    detail: { code: string | null; synchronous: boolean; dsnMessageId?: string },
    now: Date,
  ): Promise<AfterCommit | null> {
    await tx.message.updateMany({
      where: { id: message.id, workspaceId },
      data: { bounceType: 'HARD' },
    });
    if (!message.replyId) {
      await tx.messageEvent.createMany({
        data: [
          {
            ...this.eventBase(workspaceId, message, now),
            type: 'BOUNCED',
            dedupeKey: `bounce_${message.id}_hard`,
            metadata: {
              bounceType: 'HARD',
              synchronous: detail.synchronous,
              ...(detail.code ? { code: detail.code } : {}),
            },
          },
        ],
        skipDuplicates: true,
      });
    }
    const to = message.toEmails[0];
    if (to) {
      await this.suppression.addAddressInTx(tx, workspaceId, to, {
        reason: 'HARD_BOUNCE',
        sourceType: detail.synchronous ? 'send_rejected' : 'bounce_report',
        sourceId: message.id,
      });
      if (message.contactId) {
        await this.emailStatus.markBounced(
          tx,
          workspaceId,
          message.contactId,
          normalizeEmail(to),
          now,
        );
      }
    }
    if (message.replyId) {
      await this.replies.onFailed(tx, this.replyRecord(workspaceId, message), 'BOUNCED');
      return null;
    }
    const record = this.record(workspaceId, message);
    return record ? this.source.onBounce(tx, record, { kind: 'HARD' }, now) : null;
  }

  /** P3.6 hook: applies a parsed bounce report to the message it is about. */
  async recordDsn(dsn: DsnBounce, now: Date = new Date()): Promise<DsnOutcome> {
    let kind = classifyDsnStatus(dsn.status, dsn.action);
    if (kind === 'IGNORE') return 'IGNORED';
    if (dsn.heuristic) kind = 'SOFT';
    const db = createTenantClient(this.prisma, dsn.workspaceId);
    const recipient = normalizeEmail(dsn.recipient);
    let after: AfterCommit | null = null;
    const outcome = await db.$transaction(async (tx): Promise<DsnOutcome> => {
      const rows = await tx.message.findMany({
        where: {
          workspaceId: dsn.workspaceId,
          rfcMessageId: dsn.rfcMessageId,
          direction: 'OUTBOUND',
          status: { in: ['SENT', 'FAILED'] },
        },
        select: messageSelect,
      });
      const row = rows.find((m) => m.toEmails.some((t) => normalizeEmail(t) === recipient));
      // Only a report about one of our recipients counts (07 §7).
      if (!row) return 'NOT_FOUND';
      const message: BouncedMessage = { ...row, campaignId: row.recipient?.campaignId ?? null };
      if (kind === 'HARD') {
        after = await this.applyHard(
          tx,
          dsn.workspaceId,
          message,
          { code: dsn.status, synchronous: false, dsnMessageId: dsn.dsnMessageId },
          now,
        );
        return 'HARD';
      }
      return this.applySoft(tx, dsn.workspaceId, message, dsn, now, (a) => {
        after = a;
      });
    });
    if (after) await (after as AfterCommit)();
    this.logger.info(
      { workspaceId: dsn.workspaceId, outcome, heuristic: dsn.heuristic === true },
      'email.bounce_recorded',
    );
    return outcome;
  }

  private async applySoft(
    tx: TenantTx,
    workspaceId: string,
    message: BouncedMessage,
    dsn: DsnBounce,
    now: Date,
    setAfter: (after: AfterCommit | null) => void,
  ): Promise<DsnOutcome> {
    if (message.status !== 'SENT') return 'IGNORED';
    if (message.replyId) {
      await tx.message.updateMany({
        where: { id: message.id, workspaceId, status: 'SENT' },
        data: { bounceType: 'SOFT' },
      });
      await this.replies.onFailed(tx, this.replyRecord(workspaceId, message), 'SOFT_BOUNCED');
      return 'SOFT_FAILED';
    }
    // A retry already happened for this step when an earlier attempt soft-bounced.
    const earlier =
      message.recipientId && message.stepId
        ? await tx.message.count({
            where: {
              workspaceId,
              recipientId: message.recipientId,
              stepId: message.stepId,
              direction: 'OUTBOUND',
              bounceType: 'SOFT',
              id: { not: message.id },
            },
          })
        : 0;
    const retry = earlier === 0;
    await tx.message.updateMany({
      where: { id: message.id, workspaceId, status: 'SENT' },
      // A first soft bounce frees the step for its one retry (messages_exactly_once_key).
      data: retry
        ? { bounceType: 'SOFT', status: 'FAILED', errorCode: 'SOFT_BOUNCED' }
        : { bounceType: 'SOFT' },
    });
    await tx.messageEvent.createMany({
      data: [
        {
          ...this.eventBase(workspaceId, message, now),
          type: 'BOUNCED',
          dedupeKey: `bounce_${message.id}_soft`,
          metadata: {
            bounceType: 'SOFT',
            synchronous: false,
            retry,
            ...(dsn.status ? { code: dsn.status } : {}),
          },
        },
      ],
      skipDuplicates: true,
    });
    const record = this.record(workspaceId, message);
    if (record) {
      setAfter(
        await this.source.onBounce(tx, record, { kind: retry ? 'SOFT_RETRY' : 'SOFT_FAILED' }, now),
      );
    }
    return retry ? 'SOFT_RETRY' : 'SOFT_FAILED';
  }

  private eventBase(workspaceId: string, m: BouncedMessage, now: Date) {
    return {
      workspaceId,
      messageId: m.id,
      campaignId: m.campaignId,
      stepId: m.stepId,
      recipientId: m.recipientId,
      inboxConnectionId: m.inboxConnectionId,
      contactId: m.contactId,
      occurredAt: now,
    };
  }

  private replyRecord(workspaceId: string, m: BouncedMessage) {
    return {
      workspaceId,
      messageId: m.id,
      replyId: m.replyId!,
      conversationId: m.conversationId,
    };
  }

  private record(workspaceId: string, m: BouncedMessage): OutboundRecord | null {
    if (!m.recipientId || !m.stepId) return null;
    return {
      workspaceId,
      messageId: m.id,
      recipientId: m.recipientId,
      stepId: m.stepId,
      draftId: m.draftId,
      conversationId: m.conversationId,
      mailboxId: m.inboxConnectionId,
    };
  }
}
