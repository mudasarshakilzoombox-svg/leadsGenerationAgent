import { Injectable } from '@nestjs/common';
import type { OverrideClassificationRequest, Task, UpdateTaskRequest } from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { decideReplyActions } from '../domain/index.js';
import { parseActions, ReplyActions, type ReplySubject } from './reply-actions.js';

/**
 * People correcting the classifier (INB-02 AC2, INB-03 AC2, ADR-0065): a new category takes back
 * what is safe to take back (lead stage, positive reply, open tasks) and applies its own actions.
 * An unsubscribe stays: only the person can opt in again. Choosing the same category confirms it.
 */
@Injectable()
export class ReplyReviewService {
  constructor(
    private readonly actions: ReplyActions,
    private readonly audit: AuditService,
  ) {}

  async override(
    access: WorkspaceAccess,
    conversationId: string,
    messageId: string,
    body: OverrideClassificationRequest,
    meta: RequestMeta,
    now: Date = new Date(),
  ): Promise<void> {
    const { workspaceId, userId } = access;
    await access.db.$transaction(
      async (tx) => {
        const [row] = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT c.id FROM reply_classifications c
          JOIN messages m ON m.id = c.message_id AND m.workspace_id = c.workspace_id
          WHERE c.workspace_id = ${workspaceId}::uuid AND c.message_id = ${messageId}::uuid
            AND m.conversation_id = ${conversationId}::uuid
          FOR UPDATE OF c`;
        if (!row) throw new DomainError('NOT_FOUND', 'Classification not found.');
        const c = await tx.replyClassification.findFirstOrThrow({
          where: { id: row.id, workspaceId },
          select: {
            category: true,
            overriddenCategory: true,
            actions: true,
            message: {
              select: {
                contactId: true,
                recipientId: true,
                subject: true,
                bodyText: true,
                receivedAt: true,
                createdAt: true,
                conversation: { select: { assignedUserId: true } },
                inboxConnection: { select: { ownerUserId: true } },
              },
            },
          },
        });
        const m = c.message;
        const from = c.overriddenCategory ?? c.category;
        const subject: ReplySubject = {
          workspaceId,
          messageId,
          conversationId,
          contactId: m.contactId,
          recipientId: m.recipientId,
          text: `${m.subject ?? ''}\n${m.bodyText ?? ''}`,
          receivedAt: m.receivedAt ?? m.createdAt,
          assigneeUserId: m.conversation.assignedUserId ?? m.inboxConnection.ownerUserId,
          aiRunId: null,
          actorUserId: userId,
        };
        // A person is certain, and already in the inbox: no review task, no email.
        const effects = decideReplyActions({
          category: body.category,
          confidence: 1,
          injectionSuspected: false,
        }).map((e) => (e.type === 'task.respond' ? { ...e, notify: false } : e));
        const kept = await this.actions.undo(tx, subject, parseActions(c.actions), effects, now);
        const respond = effects.some((e) => e.type === 'task.respond');
        await tx.task.updateMany({
          where: {
            workspaceId,
            conversationId,
            messageId,
            status: 'OPEN',
            type: {
              in: respond
                ? ['REVIEW_CLASSIFICATION']
                : ['REVIEW_CLASSIFICATION', 'RESPOND_TO_REPLY'],
            },
          },
          data: {
            status: 'DISMISSED',
            completedAt: now,
            completedByUserId: userId,
            notifyRequestedAt: null,
          },
        });
        // A task still open for this reply stays as it is.
        const open = await tx.task.findFirst({
          where: {
            workspaceId,
            conversationId,
            messageId,
            status: 'OPEN',
            type: 'RESPOND_TO_REPLY',
          },
          select: { id: true },
        });
        const added = await this.actions.apply(
          tx,
          subject,
          effects.filter((e) => !(e.type === 'task.respond' && open)),
          now,
        );
        await tx.replyClassification.updateMany({
          where: { id: row.id, workspaceId },
          data: {
            overriddenCategory: body.category,
            overriddenByUserId: userId,
            overriddenAt: now,
            actions: [...kept, ...added],
          },
        });
        await this.audit.record(
          {
            action: 'reply_classification.overridden',
            workspaceId,
            actorUserId: userId,
            targetType: 'message',
            targetId: messageId,
            metadata: { from, to: body.category, classified: c.category },
          },
          meta,
          tx,
        );
      },
      { timeout: 20_000 },
    );
  }

  /** "Mark done" or "Dismiss" on an inbox task. Closing a closed task again changes nothing. */
  async updateTask(
    access: WorkspaceAccess,
    taskId: string,
    body: UpdateTaskRequest,
  ): Promise<Task> {
    const where = { id: taskId, workspaceId: access.workspaceId };
    await access.db.task.updateMany({
      where: { ...where, status: 'OPEN' },
      data: {
        status: body.status,
        completedAt: new Date(),
        completedByUserId: access.userId,
        notifyRequestedAt: null,
      },
    });
    const task = await access.db.task.findFirst({
      where,
      select: { id: true, type: true, status: true, conversationId: true, completedAt: true },
    });
    if (!task) throw new DomainError('NOT_FOUND', 'Task not found.');
    return { ...task, completedAt: task.completedAt?.toISOString() ?? null };
  }
}
