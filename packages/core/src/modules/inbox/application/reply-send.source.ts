import { Injectable } from '@nestjs/common';
import type { ReplyFailureCode } from '@lga/contracts';
import type { ReplyStatus } from '../../../generated/prisma/client.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import type {
  ReplyPlan,
  ReplyRecord,
  ReplyRef,
  ReplySource,
  SendBlock,
} from '../../email-engine/index.js';
import { blockReasonOf, REPLY_EXPIRES_MS } from '../domain/index.js';

/**
 * The inbox side of sending a reply (INB-04, ADR-0066): what the OutboundSender needs for one
 * stored reply, and what follows. A sent reply ends the "answer this reply" task and moves the
 * conversation to "waiting for them"; one that did not reach the person brings it back.
 */
@Injectable()
export class InboxReplySource implements ReplySource {
  async load(tx: TenantTx, ref: ReplyRef, now: Date): Promise<ReplyPlan | null> {
    const { workspaceId, replyId } = ref;
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM conversation_replies
      WHERE id = ${replyId}::uuid AND workspace_id = ${workspaceId}::uuid AND status = 'QUEUED'
      FOR UPDATE`;
    if (!locked[0]) return null;
    const row = await tx.conversationReply.findFirstOrThrow({
      where: { id: replyId, workspaceId },
      select: {
        bodyText: true,
        createdAt: true,
        conversationId: true,
        answeredMessage: {
          select: { fromEmail: true, subject: true, rfcMessageId: true, references: true },
        },
        conversation: {
          select: {
            subject: true,
            providerThreadId: true,
            inboxConnectionId: true,
            contactId: true,
            contact: { select: { email: true } },
          },
        },
      },
    });
    const { answeredMessage: answered, conversation } = row;
    const live = await tx.message.findFirst({
      where: { workspaceId, replyId, direction: 'OUTBOUND', status: { not: 'FAILED' } },
      select: { id: true },
    });
    if (!live) {
      const code: ReplyFailureCode | null =
        now.getTime() - row.createdAt.getTime() >= REPLY_EXPIRES_MS
          ? 'EXPIRED'
          : !row.bodyText || !answered.fromEmail
            ? 'SEND_FAILED'
            : null;
      if (code) {
        await this.failed(tx, { ...ref, conversationId: row.conversationId }, 'FAILED', code);
        return null;
      }
    }
    return {
      ...ref,
      conversationId: row.conversationId,
      contactId: conversation.contactId,
      mailboxId: conversation.inboxConnectionId,
      to: answered.fromEmail ?? '',
      contactEmail: conversation.contact?.email ?? null,
      // An inbound subject can hold anything: one line, and not endless.
      subject: (conversation.subject ?? answered.subject ?? '').replace(/\s+/g, ' ').slice(0, 500),
      bodyText: row.bodyText ?? '',
      inReplyTo: answered.rfcMessageId,
      references: [...answered.references, answered.rfcMessageId].slice(-10),
      providerThreadId: conversation.providerThreadId,
    };
  }

  onBlocked(tx: TenantTx, plan: ReplyPlan, block: SendBlock): Promise<void> {
    return this.failed(tx, plan, 'BLOCKED', blockReasonOf(block));
  }

  onFailed(tx: TenantTx, record: ReplyRecord, code: string): Promise<void> {
    return this.failed(tx, record, 'FAILED', code);
  }

  async onSent(tx: TenantTx, record: ReplyRecord, sentAt: Date): Promise<void> {
    const { workspaceId, conversationId, replyId } = record;
    await tx.conversationReply.updateMany({
      where: { id: replyId, workspaceId },
      data: { status: 'SENT', sentAt, reasonCode: null },
    });
    const reply = await tx.conversationReply.findFirst({
      where: { id: replyId, workspaceId },
      select: { authorUserId: true, answeredMessage: { select: { id: true, createdAt: true } } },
    });
    if (!reply) return;
    // They wrote again in the meantime: that message still needs an answer.
    const newer = await tx.message.findFirst({
      where: {
        workspaceId,
        conversationId,
        direction: 'INBOUND',
        inboundKind: 'REPLY',
        id: { not: reply.answeredMessage.id },
        createdAt: { gt: reply.answeredMessage.createdAt },
      },
      select: { id: true },
    });
    if (newer) return;
    await tx.conversation.updateMany({
      where: { id: conversationId, workspaceId },
      data: { status: 'AWAITING_REPLY', snoozedUntil: null },
    });
    await tx.task.updateMany({
      where: { workspaceId, conversationId, type: 'RESPOND_TO_REPLY', status: 'OPEN' },
      data: {
        status: 'DONE',
        completedAt: sentAt,
        completedByUserId: reply.authorUserId,
        notifyRequestedAt: null,
      },
    });
  }

  private async failed(
    tx: TenantTx,
    s: { workspaceId: string; replyId: string; conversationId: string },
    status: Extract<ReplyStatus, 'FAILED' | 'BLOCKED'>,
    code: string,
  ): Promise<void> {
    await tx.conversationReply.updateMany({
      where: { id: s.replyId, workspaceId: s.workspaceId },
      data: { status, reasonCode: code.slice(0, 64) },
    });
    // Unread again, so a person notices that nobody got the answer.
    await tx.conversation.updateMany({
      where: { id: s.conversationId, workspaceId: s.workspaceId },
      data: { status: 'OPEN', isUnread: true, snoozedUntil: null },
    });
  }
}
