import { Injectable } from '@nestjs/common';
import type { PendingReply, ReplyBlockReason, SendReplyRequest } from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { type RateLimitRule, RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { ReplyJobs } from '../infrastructure/reply-jobs.js';
import { ReplyStateReader } from './reply-state.js';

const REPLY_LIMIT: RateLimitRule = { scope: 'inbox:reply', limit: 120, windowSeconds: 3600 };

const BLOCK_DETAIL: Record<ReplyBlockReason, string> = {
  SENDING_OFF: 'Sending email is switched off right now.',
  WORKSPACE_BLOCKED: 'This workspace cannot send email right now.',
  SUPPRESSED: 'This person is on your suppression list, so we cannot email them.',
  MAILBOX_NOT_CONNECTED: 'The mailbox of this conversation is not connected.',
  NO_INBOUND: 'There is no message to answer in this conversation.',
};

export const replyBlocked = (reason: ReplyBlockReason) =>
  new DomainError('CONFLICT', BLOCK_DETAIL[reason], { extensions: { reason } });

/**
 * Sending a reply from the inbox, API side (INB-04, ADR-0066): stored first, then sent by the
 * worker through the OutboundSender. The Idempotency-Key is kept on the row, so a repeated request
 * never makes a second email, even when Valkey lost its copy.
 */
@Injectable()
export class RepliesService {
  constructor(
    private readonly state: ReplyStateReader,
    private readonly jobs: ReplyJobs,
    private readonly audit: AuditService,
    private readonly limiter: RateLimiter,
  ) {}

  async send(
    access: WorkspaceAccess,
    conversationId: string,
    body: SendReplyRequest,
    idempotencyKey: string,
    meta: RequestMeta,
  ): Promise<PendingReply> {
    const { workspaceId, userId } = access;
    await this.limiter.consume(REPLY_LIMIT, userId);
    const state = await this.state.read(access.db, workspaceId, conversationId);
    if (!state) throw new DomainError('NOT_FOUND', 'Conversation not found.');

    const { reply, created } = await access.db.$transaction(async (tx) => {
      // One request at a time per conversation.
      await tx.$queryRaw`
        SELECT id FROM conversations
        WHERE id = ${conversationId}::uuid AND workspace_id = ${workspaceId}::uuid
        FOR UPDATE`;
      const select = {
        id: true,
        conversationId: true,
        status: true,
        reasonCode: true,
        bodyText: true,
        createdAt: true,
      } as const;
      const same = await tx.conversationReply.findFirst({
        where: { workspaceId, idempotencyKey },
        select,
      });
      if (same) {
        if (same.conversationId !== conversationId || same.bodyText !== body.bodyText) {
          throw new DomainError(
            'IDEMPOTENCY_CONFLICT',
            'This Idempotency-Key was already used for a different reply.',
          );
        }
        return { reply: same, created: false };
      }
      const answered = await tx.message.findFirst({
        where: { id: body.messageId, workspaceId, conversationId, direction: 'INBOUND' },
        select: { fromEmail: true, inboundKind: true },
      });
      if (!answered) throw new DomainError('NOT_FOUND', 'Message not found.');
      if (!answered.fromEmail || answered.inboundKind === 'BOUNCE')
        throw replyBlocked('NO_INBOUND');
      if (state.block) throw replyBlocked(state.block);
      const waiting = await tx.conversationReply.findFirst({
        where: { workspaceId, conversationId, status: 'QUEUED' },
        select: { id: true },
      });
      if (waiting) {
        throw new DomainError(
          'CONFLICT',
          'Your last reply is still being sent. Try again shortly.',
        );
      }
      const row = await tx.conversationReply.create({
        data: {
          workspaceId,
          conversationId,
          answeredMessageId: body.messageId,
          authorUserId: userId,
          bodyText: body.bodyText,
          idempotencyKey,
        },
        select,
      });
      await this.audit.record(
        {
          action: 'conversation.replied',
          workspaceId,
          actorUserId: userId,
          targetType: 'conversation',
          targetId: conversationId,
          metadata: { replyId: row.id, messageId: body.messageId },
        },
        meta,
        tx,
      );
      return { reply: row, created: true };
    });
    if (created) {
      await this.jobs.enqueueReply({
        workspaceId,
        replyId: reply.id,
        actorUserId: userId,
        requestId: meta.requestId ?? 'api',
      });
    }
    return {
      id: reply.id,
      status: reply.status,
      reasonCode: null,
      bodyText: reply.bodyText,
      authorName: null,
      createdAt: reply.createdAt.toISOString(),
    };
  }
}
