import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { Notifier } from '../../notifications/index.js';

/**
 * "New reply to answer" notices (INB-03, owner decision 2026-12-29, ADR-0065): one per conversation,
 * to the mailbox owner, else the workspace Owner. The request is a marker on the task, so an email
 * lost between the commit and the queue is sent by the `reply-task-notify` reconciler.
 */
@Injectable()
export class ReplyNotifier {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifier: Notifier,
  ) {}

  /** Sends the pending notices of one conversation, or of every workspace (reconciler). */
  async flush(
    scope: { workspaceId: string; conversationId: string } | { requestedBefore: Date },
    limit = 100,
  ): Promise<{ examined: number; sent: number }> {
    const tasks = await this.prisma.task.findMany({
      where:
        'conversationId' in scope
          ? { ...scope, notifyRequestedAt: { not: null } }
          : { notifyRequestedAt: { lt: scope.requestedBefore } },
      orderBy: { notifyRequestedAt: 'asc' },
      take: limit,
      select: {
        id: true,
        workspaceId: true,
        status: true,
        conversation: { select: { inboxConnection: { select: { ownerUserId: true } } } },
      },
    });
    let sent = 0;
    for (const task of tasks) {
      const userId =
        task.status === 'OPEN'
          ? await this.recipient(task.workspaceId, task.conversation.inboxConnection.ownerUserId)
          : null;
      if (userId) {
        // The occurrence drops a second notice after a crash before the update below.
        const stored = await this.notifier.notify({
          workspaceId: task.workspaceId,
          type: 'reply.needs_response',
          userIds: [userId],
          refs: { taskId: task.id },
          occurrence: task.id,
        });
        if (!stored) continue;
        sent++;
      }
      await this.prisma.task.updateMany({
        where: { id: task.id, workspaceId: task.workspaceId },
        data: { notifyRequestedAt: null, ...(userId ? { notifiedAt: new Date() } : {}) },
      });
    }
    return { examined: tasks.length, sent };
  }

  private async recipient(workspaceId: string, ownerUserId: string | null): Promise<string | null> {
    const members = await this.prisma.workspaceMember.findMany({
      where: {
        workspaceId,
        user: { deletedAt: null },
        OR: [{ roleKey: 'OWNER' }, ...(ownerUserId ? [{ userId: ownerUserId }] : [])],
      },
      select: { userId: true, roleKey: true },
    });
    return (members.find((m) => m.userId === ownerUserId) ?? members[0])?.userId ?? null;
  }
}
