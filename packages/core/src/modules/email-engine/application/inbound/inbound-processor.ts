import { Inject, Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../../database/prisma.service.js';
import { Prisma } from '../../../../generated/prisma/client.js';
import { createTenantClient, type TenantTx } from '../../../../tenancy/tenant-client.js';
import { UnsubscribeService } from '../../../compliance/index.js';
import { normalizeEmail } from '../../../identity/domain/index.js';
import {
  classifyInbound,
  type InboundKind,
  matchThread,
  messageIdsIn,
  normalizeSubject,
  oooPausedUntil,
  ourMessageIdsIn,
  parseDsnHeuristic,
  parseOooReturnDate,
  snippetOf,
  type ThreadCandidate,
} from '../../domain/inbound.js';
import { parseInbound, type ParsedInbound } from '../../infrastructure/inbound-parser.js';
import { BounceProcessor, type DsnBounce } from '../bounce-processor.js';
import { INBOUND_EFFECTS, type InboundEffects } from './inbound-effects.js';

// One inbound message, end to end (PRD SND-04, 07 §7, ADR-0063): parse, dedupe, type, match the
// thread, store (text and sanitised HTML only), and apply the deterministic effects in the same
// transaction. Idempotent: the `(workspace, mailbox, rfc_message_id)` key makes a replay of the
// same message a no-op, so sync can re-read a batch after a crash.

/** The mailbox being synced. */
export interface SyncingMailbox {
  id: string;
  workspaceId: string;
  /** The mailbox's own address, normalised. */
  emailNormalized: string;
}

/** One message as the reader returns it (never logged). */
export interface InboundItem {
  providerMessageId: string;
  providerThreadId: string | null;
  raw: Buffer;
  receivedAt: Date | null;
}

export type InboundOutcome =
  | { outcome: 'own' | 'duplicate' }
  | { outcome: 'stored'; messageId: string; kind: InboundKind; rule: 1 | 2 | 3 | 4 | 5 };

/** Leads a thread of ours stays matchable by sender and subject after it ended (07 §7.3). */
const RECENT_ENROLLMENT_MS = 30 * 86_400_000;

class Duplicate extends Error {}

@Injectable()
export class InboundProcessor {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(INBOUND_EFFECTS) private readonly effects: InboundEffects,
    private readonly unsubscribes: UnsubscribeService,
    private readonly bounces: BounceProcessor,
    @InjectPinoLogger(InboundProcessor.name) private readonly logger: PinoLogger,
  ) {}

  async process(
    mailbox: SyncingMailbox,
    item: InboundItem,
    now: Date = new Date(),
  ): Promise<InboundOutcome> {
    const parsed = await parseInbound(item.raw);
    // Our own mail (a copy in the inbox, a message to ourselves) is not an answer.
    if (parsed.headers['x-lga-ref'] !== undefined || parsed.from === mailbox.emailNormalized) {
      return { outcome: 'own' };
    }
    const { workspaceId } = mailbox;
    const db = createTenantClient(this.prisma, workspaceId);
    const existing = await db.message.findFirst({
      where: { workspaceId, inboxConnectionId: mailbox.id, rfcMessageId: parsed.rfcMessageId },
      select: { id: true },
    });
    if (existing) return { outcome: 'duplicate' };

    const kind = classifyInbound({
      from: parsed.from,
      subject: parsed.subject,
      headers: parsed.headers,
      deliveryReport: parsed.deliveryReport,
      text: parsed.text,
    });
    const receivedAt = item.receivedAt ?? parsed.date ?? now;
    const dsns = kind === 'BOUNCE' ? this.dsnReports(parsed, workspaceId) : [];

    let stored: InboundOutcome;
    try {
      stored = await db.$transaction(
        async (tx) => this.store(tx, mailbox, item, parsed, kind, dsns, receivedAt, now),
        { timeout: 20_000 },
      );
    } catch (error) {
      if (error instanceof Duplicate) return { outcome: 'duplicate' };
      throw error;
    }
    // Bounces settle in their own transactions (the BounceProcessor's), after the report is
    // stored. A crash in between loses nothing: recordDsn is idempotent per message, and the
    // stuck message is still SENT, so the next report or the soft-bounce path catches it.
    for (const dsn of dsns) await this.bounces.recordDsn(dsn, now);
    if (stored.outcome === 'stored') {
      this.logger.info(
        {
          workspaceId,
          mailboxId: mailbox.id,
          messageId: stored.messageId,
          kind: stored.kind,
          rule: stored.rule,
          dsnRecipients: dsns.length,
        },
        'inbox.message_stored',
      );
    }
    return stored;
  }

  private async store(
    tx: TenantTx,
    mailbox: SyncingMailbox,
    item: InboundItem,
    parsed: ParsedInbound,
    kind: InboundKind,
    dsns: DsnBounce[],
    receivedAt: Date,
    now: Date,
  ): Promise<InboundOutcome> {
    const { workspaceId } = mailbox;
    const sender =
      kind === 'BOUNCE' || !parsed.from
        ? null
        : await tx.contact.findFirst({
            where: { workspaceId, emailNormalized: normalizeEmail(parsed.from), deletedAt: null },
            orderBy: { createdAt: 'asc' },
            select: { id: true },
          });

    const referenced = [
      ...new Set([
        ...(parsed.inReplyTo ? [parsed.inReplyTo] : []),
        ...parsed.references,
        ...dsns.map((d) => d.rfcMessageId),
      ]),
    ];
    const subject = normalizeSubject(parsed.subject);
    const match = matchThread({
      byHeaders: await this.byMessageIds(tx, mailbox, referenced),
      byProviderThread: item.providerThreadId
        ? await this.byProviderThread(tx, mailbox, item.providerThreadId)
        : null,
      byQuotedId:
        kind === 'BOUNCE'
          ? null
          : await this.byMessageIds(tx, mailbox, ourMessageIdsIn(parsed.text)),
      bySenderAndSubject:
        sender && subject
          ? await this.bySenderAndSubject(tx, mailbox, sender.id, subject, now)
          : null,
    });
    const candidate: ThreadCandidate | null = match.candidate;
    // The person: the matched thread's contact (a colleague answering counts, 07 §7.3), else
    // the sender when they are a contact (owner decision 2026-12-12: an unmatched reply from a
    // contact still stops their sequences).
    const contactId = candidate?.contactId ?? sender?.id ?? null;

    const conversationId =
      candidate?.conversationId ??
      (
        await tx.conversation.create({
          data: {
            workspaceId,
            inboxConnectionId: mailbox.id,
            contactId: kind === 'BOUNCE' ? null : contactId,
            providerThreadId: item.providerThreadId,
            subject: parsed.subject,
            lastMessageAt: receivedAt,
            lastInboundAt: receivedAt,
            isUnread: kind !== 'BOUNCE',
          },
          select: { id: true },
        })
      ).id;
    if (candidate) {
      await tx.conversation.updateMany({
        where: { id: candidate.conversationId, workspaceId },
        data: {
          lastInboundAt: receivedAt,
          ...(kind === 'BOUNCE' ? {} : { isUnread: true }),
          // A person wrote: done, snoozed and "waiting for them" are over (INB-04, ADR-0066).
          ...(kind === 'REPLY' ? { status: 'OPEN' as const, snoozedUntil: null } : {}),
          ...(item.providerThreadId ? { providerThreadId: item.providerThreadId } : {}),
        },
      });
      await tx.conversation.updateMany({
        where: { id: candidate.conversationId, workspaceId, lastMessageAt: { lt: receivedAt } },
        data: { lastMessageAt: receivedAt },
      });
    }

    const messageId = (
      await tx.message.createManyAndReturn({
        data: [
          {
            workspaceId,
            conversationId,
            inboxConnectionId: mailbox.id,
            recipientId: candidate?.recipientId ?? null,
            contactId,
            direction: 'INBOUND',
            status: 'RECEIVED',
            rfcMessageId: parsed.rfcMessageId,
            inReplyTo: parsed.inReplyTo,
            references: parsed.references,
            providerMessageId: item.providerMessageId,
            fromEmail: parsed.from,
            toEmails: parsed.to,
            ccEmails: parsed.cc,
            subject: parsed.subject,
            snippet: snippetOf(parsed.text) || null,
            bodyText: parsed.text,
            bodyHtmlSanitized: parsed.html,
            isBounce: kind === 'BOUNCE',
            inboundKind: kind,
            attachments: parsed.attachments.length
              ? (parsed.attachments as unknown as Prisma.InputJsonValue)
              : Prisma.DbNull,
            receivedAt,
          },
        ],
        skipDuplicates: true,
        select: { id: true },
      })
    )[0]?.id;
    // Stored meanwhile by another run: roll back the conversation work too.
    if (!messageId) throw new Duplicate();

    if (contactId) {
      const subjectOf = {
        workspaceId,
        contactId,
        recipientId: candidate?.recipientId ?? null,
        messageId,
        occurredAt: receivedAt,
      };
      switch (kind) {
        case 'REPLY': {
          const effect = await this.effects.onReply(tx, subjectOf);
          for (const r of effect.replied)
            await this.recordReplied(tx, mailbox, r, messageId, receivedAt, match.rule);
          break;
        }
        case 'OUT_OF_OFFICE': {
          const back = parseOooReturnDate(`${parsed.subject ?? ''}\n${parsed.text}`, receivedAt);
          await this.effects.onOutOfOffice(tx, {
            ...subjectOf,
            until: oooPausedUntil(back, receivedAt),
          });
          break;
        }
        case 'UNSUBSCRIBE': {
          const campaign = candidate?.recipientId
            ? await tx.campaignRecipient.findFirst({
                where: { id: candidate.recipientId, workspaceId },
                select: { campaignId: true },
              })
            : null;
          await this.unsubscribes.applyInTx(tx, {
            workspaceId,
            contactId,
            campaignId: campaign?.campaignId ?? null,
            method: 'MAILTO',
            tokenKeyId: null,
            messageId,
          });
          break;
        }
        case 'AUTO_REPLY':
        case 'BOUNCE':
          break;
      }
    }
    return { outcome: 'stored', messageId, kind, rule: match.rule };
  }

  /** The first REPLIED event of an enrollment, on the step last sent (11 §2). */
  private async recordReplied(
    tx: TenantTx,
    mailbox: SyncingMailbox,
    r: { recipientId: string; campaignId: string },
    messageId: string,
    occurredAt: Date,
    rule: number,
  ): Promise<void> {
    const last = await tx.message.findFirst({
      where: {
        workspaceId: mailbox.workspaceId,
        recipientId: r.recipientId,
        direction: 'OUTBOUND',
        status: 'SENT',
      },
      orderBy: { sentAt: 'desc' },
      select: { stepId: true, contactId: true, inboxConnectionId: true },
    });
    await tx.messageEvent.createMany({
      data: [
        {
          workspaceId: mailbox.workspaceId,
          messageId,
          campaignId: r.campaignId,
          stepId: last?.stepId ?? null,
          recipientId: r.recipientId,
          inboxConnectionId: last?.inboxConnectionId ?? mailbox.id,
          contactId: last?.contactId ?? null,
          type: 'REPLIED',
          dedupeKey: `reply_${r.recipientId}`,
          occurredAt,
          metadata: { rule },
        },
      ],
      skipDuplicates: true,
    });
  }

  /** Rule 1 (headers) and rule 3 (quoted ids): our messages of this mailbox named by id. */
  private async byMessageIds(
    tx: TenantTx,
    mailbox: SyncingMailbox,
    ids: readonly string[],
  ): Promise<ThreadCandidate | null> {
    if (ids.length === 0) return null;
    const variants = [...new Set(ids.flatMap((id) => [id, id.toLowerCase()]))].slice(0, 100);
    const found = await tx.message.findFirst({
      where: {
        workspaceId: mailbox.workspaceId,
        inboxConnectionId: mailbox.id,
        rfcMessageId: { in: variants },
      },
      // Our outbound messages carry the enrollment; prefer them (OUTBOUND sorts first), then
      // the newest.
      orderBy: [{ direction: 'asc' }, { createdAt: 'desc' }],
      select: { conversationId: true, contactId: true, recipientId: true, direction: true },
    });
    if (!found) return null;
    return this.withRecipient(tx, mailbox.workspaceId, found);
  }

  /** Rule 2: a conversation of this mailbox with the provider's thread id. */
  private async byProviderThread(
    tx: TenantTx,
    mailbox: SyncingMailbox,
    threadId: string,
  ): Promise<ThreadCandidate | null> {
    const conversation = await tx.conversation.findFirst({
      where: {
        workspaceId: mailbox.workspaceId,
        inboxConnectionId: mailbox.id,
        providerThreadId: threadId,
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, contactId: true },
    });
    if (!conversation) return null;
    return this.withRecipient(tx, mailbox.workspaceId, {
      conversationId: conversation.id,
      contactId: conversation.contactId,
      recipientId: null,
    });
  }

  /** Rule 4: the sender's live or recent enrollment from this mailbox, same subject. */
  private async bySenderAndSubject(
    tx: TenantTx,
    mailbox: SyncingMailbox,
    contactId: string,
    subject: string,
    now: Date,
  ): Promise<ThreadCandidate | null> {
    const recipients = await tx.campaignRecipient.findMany({
      where: {
        workspaceId: mailbox.workspaceId,
        contactId,
        inboxConnectionId: mailbox.id,
        conversationId: { not: null },
        OR: [
          { status: { in: ['PENDING', 'ACTIVE', 'PAUSED'] } },
          { completedAt: { gte: new Date(now.getTime() - RECENT_ENROLLMENT_MS) } },
        ],
      },
      orderBy: { enrolledAt: 'desc' },
      take: 10,
      select: { id: true, conversationId: true, conversation: { select: { subject: true } } },
    });
    const hit = recipients.find((r) => normalizeSubject(r.conversation?.subject) === subject);
    return hit?.conversationId
      ? { conversationId: hit.conversationId, contactId, recipientId: hit.id }
      : null;
  }

  /** Fills in the enrollment of a conversation when the matched row did not carry it. */
  private async withRecipient(
    tx: TenantTx,
    workspaceId: string,
    c: { conversationId: string; contactId: string | null; recipientId: string | null },
  ): Promise<ThreadCandidate> {
    if (c.recipientId)
      return {
        conversationId: c.conversationId,
        contactId: c.contactId,
        recipientId: c.recipientId,
      };
    const recipient = await tx.campaignRecipient.findFirst({
      where: { workspaceId, conversationId: c.conversationId },
      orderBy: { enrolledAt: 'desc' },
      select: { id: true, contactId: true },
    });
    return {
      conversationId: c.conversationId,
      contactId: c.contactId ?? recipient?.contactId ?? null,
      recipientId: recipient?.id ?? null,
    };
  }

  /**
   * The bounces a report describes (07 §7.2): each DSN recipient block for each original
   * Message-ID; a report without DSN structure only as a heuristic (soft at most, and only when
   * the address is our message's recipient: recordDsn checks that).
   */
  private dsnReports(parsed: ParsedInbound, workspaceId: string): DsnBounce[] {
    const out: DsnBounce[] = [];
    if (parsed.dsn && parsed.dsn.recipients.length) {
      const originals = parsed.dsn.originalMessageIds.length
        ? parsed.dsn.originalMessageIds
        : [...(parsed.inReplyTo ? [parsed.inReplyTo] : []), ...parsed.references];
      for (const rfcMessageId of originals.slice(0, 5)) {
        for (const r of parsed.dsn.recipients) {
          out.push({
            workspaceId,
            rfcMessageId,
            recipient: r.recipient,
            status: r.status,
            action: r.action,
            dsnMessageId: parsed.rfcMessageId,
          });
        }
      }
      return out;
    }
    const heuristic = parseDsnHeuristic(parsed.text);
    // Without structure only a permanent failure counts, never a delay notice: a delayed
    // message may still arrive, and a retry would then send it twice.
    if (!heuristic.permanent) return out;
    const originals = [
      ...new Set([
        ...messageIdsIn(parsed.text),
        ...ourMessageIdsIn(parsed.text),
        ...(parsed.inReplyTo ? [parsed.inReplyTo] : []),
        ...parsed.references,
      ]),
    ];
    for (const rfcMessageId of originals.slice(0, 5)) {
      for (const recipient of heuristic.addresses.slice(0, 10)) {
        out.push({
          workspaceId,
          rfcMessageId,
          recipient,
          status: heuristic.status,
          action: 'failed',
          dsnMessageId: parsed.rfcMessageId,
          heuristic: true,
        });
      }
    }
    return out;
  }
}
