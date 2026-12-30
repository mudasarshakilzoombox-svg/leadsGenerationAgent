import { Injectable } from '@nestjs/common';
import {
  type AssignConversationRequest,
  SNOOZE_MAX_DAYS,
  type UpdateConversationRequest,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import type { MemberRemovalHook } from '../../workspaces/index.js';

const DAY_MS = 86_400_000;

/** Conversations hidden by a snooze that has not ended. No job wakes them: the query does. */
export const notSnoozed = (now: Date) => ({
  OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: now } }],
});

/**
 * The state of a conversation (INB-01, INB-04, ADR-0066): read, done, snoozed, assigned. "Done"
 * also closes its open tasks; reopening gives back the ones of the newest message.
 */
@Injectable()
export class ConversationsService implements MemberRemovalHook {
  constructor(private readonly audit: AuditService) {}

  /** The number in the navigation: snoozed conversations do not count. */
  async unreadCount(access: WorkspaceAccess, now: Date = new Date()): Promise<number> {
    return access.db.conversation.count({
      where: { workspaceId: access.workspaceId, isUnread: true, ...notSnoozed(now) },
    });
  }

  async update(
    access: WorkspaceAccess,
    conversationId: string,
    body: UpdateConversationRequest,
    now: Date = new Date(),
  ): Promise<void> {
    const { workspaceId, userId } = access;
    const until = body.snoozedUntil ? new Date(body.snoozedUntil) : null;
    if (until && (until <= now || until.getTime() > now.getTime() + SNOOZE_MAX_DAYS * DAY_MS)) {
      const message = `Choose a time in the next ${SNOOZE_MAX_DAYS} days.`;
      throw new DomainError('VALIDATION_FAILED', message, {
        errors: [{ pointer: '/snoozedUntil', code: 'out_of_range', message }],
      });
    }
    await access.db.$transaction(async (tx) => {
      const current = await this.lock(tx, workspaceId, conversationId);
      await tx.conversation.updateMany({
        where: { id: conversationId, workspaceId },
        data: {
          ...(body.isUnread !== undefined ? { isUnread: body.isUnread } : {}),
          ...(body.status === 'CLOSED'
            ? { status: 'CLOSED', snoozedUntil: null, isUnread: false }
            : body.status === 'OPEN'
              ? { status: 'OPEN', snoozedUntil: null }
              : {}),
          ...(body.snoozedUntil !== undefined && body.status !== 'CLOSED'
            ? { snoozedUntil: until, ...(until ? { isUnread: false } : {}) }
            : {}),
        },
      });
      if (body.status === 'CLOSED' && current.status !== 'CLOSED') {
        const closed = { completedAt: now, completedByUserId: userId, notifyRequestedAt: null };
        const open = { workspaceId, conversationId, status: 'OPEN' as const };
        await tx.task.updateMany({
          where: { ...open, type: 'RESPOND_TO_REPLY' },
          data: { status: 'DONE', ...closed },
        });
        // Nobody confirmed the category: the check is put aside, not done.
        await tx.task.updateMany({
          where: { ...open, type: 'REVIEW_CLASSIFICATION' },
          data: { status: 'DISMISSED', ...closed },
        });
      }
      if (body.status === 'OPEN' && current.status === 'CLOSED')
        await this.reopenTasks(tx, workspaceId, conversationId);
    });
  }

  /** Assigns (or unassigns) the conversation and its open tasks (INB-04 AC3). */
  async assign(
    access: WorkspaceAccess,
    conversationId: string,
    body: AssignConversationRequest,
    meta: RequestMeta,
  ): Promise<void> {
    const { workspaceId } = access;
    await access.db.$transaction(async (tx) => {
      const current = await this.lock(tx, workspaceId, conversationId);
      if (current.assigned_user_id === body.userId) return;
      if (body.userId) {
        const member = await tx.workspaceMember.findFirst({
          where: { workspaceId, userId: body.userId },
          select: { roleKey: true },
        });
        if (!member || member.roleKey === 'READ_ONLY') {
          throw new DomainError(
            'UNPROCESSABLE',
            'Choose a member of this workspace who can reply.',
          );
        }
      }
      await tx.conversation.updateMany({
        where: { id: conversationId, workspaceId },
        data: { assignedUserId: body.userId },
      });
      await tx.task.updateMany({
        where: { workspaceId, conversationId, status: 'OPEN' },
        data: { assigneeUserId: body.userId },
      });
      await this.audit.record(
        {
          action: body.userId ? 'conversation.assigned' : 'conversation.unassigned',
          workspaceId,
          actorUserId: access.userId,
          targetType: 'conversation',
          targetId: conversationId,
          metadata: body.userId ? { userId: body.userId } : {},
        },
        meta,
        tx,
      );
    });
  }

  /** The reply led to a meeting (MTG-02): nobody has to answer it any more. */
  async answered(
    tx: TenantTx,
    s: { workspaceId: string; conversationId: string; actorUserId: string; at: Date },
  ): Promise<void> {
    await this.lock(tx, s.workspaceId, s.conversationId);
    await tx.task.updateMany({
      where: {
        workspaceId: s.workspaceId,
        conversationId: s.conversationId,
        status: 'OPEN',
        type: 'RESPOND_TO_REPLY',
      },
      data: {
        status: 'DONE',
        completedAt: s.at,
        completedByUserId: s.actorUserId,
        notifyRequestedAt: null,
      },
    });
  }

  /** WS-04: a removed member keeps no conversations and no open tasks. */
  async memberRemoved(
    tx: TenantTx,
    s: { workspaceId: string; removedUserId: string },
  ): Promise<void> {
    await tx.conversation.updateMany({
      where: { workspaceId: s.workspaceId, assignedUserId: s.removedUserId },
      data: { assignedUserId: null },
    });
    await tx.task.updateMany({
      where: { workspaceId: s.workspaceId, assigneeUserId: s.removedUserId, status: 'OPEN' },
      data: { assigneeUserId: null },
    });
  }

  private async lock(tx: TenantTx, workspaceId: string, conversationId: string) {
    const [row] = await tx.$queryRaw<Array<{ status: string; assigned_user_id: string | null }>>`
      SELECT status::text AS status, assigned_user_id FROM conversations
      WHERE id = ${conversationId}::uuid AND workspace_id = ${workspaceId}::uuid
      FOR UPDATE`;
    if (!row) throw new DomainError('NOT_FOUND', 'Conversation not found.');
    return row;
  }

  private async reopenTasks(
    tx: TenantTx,
    workspaceId: string,
    conversationId: string,
  ): Promise<void> {
    const last = await tx.message.findFirst({
      where: { workspaceId, conversationId, direction: 'INBOUND' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, classification: { select: { overriddenAt: true } } },
    });
    if (!last) return;
    for (const type of ['RESPOND_TO_REPLY', 'REVIEW_CLASSIFICATION'] as const) {
      // A person already settled the category.
      if (type === 'REVIEW_CLASSIFICATION' && last.classification?.overriddenAt) continue;
      const tasks = await tx.task.findMany({
        where: { workspaceId, conversationId, type },
        orderBy: { createdAt: 'desc' },
        select: { id: true, status: true, messageId: true },
      });
      const task = tasks.find((t) => t.messageId === last.id);
      if (!task || tasks.some((t) => t.status === 'OPEN')) continue;
      await tx.task.updateMany({
        where: { id: task.id, workspaceId },
        data: { status: 'OPEN', completedAt: null, completedByUserId: null },
      });
    }
  }
}
