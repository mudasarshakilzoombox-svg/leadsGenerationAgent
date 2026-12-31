import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  type EmailedNotificationType,
  type NotificationRefs,
  NotificationRefsSchema,
  type NotificationType,
  parseNotificationPreferences,
  wantsEmail,
} from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { jobId } from '../../../queue/jobs.js';
import { NotificationDispatcher } from '../notification-dispatcher.js';

export interface NotifyInput {
  workspaceId: string;
  type: NotificationType;
  /** Anyone who is not a member of the workspace any more is left out. */
  userIds: Iterable<string>;
  refs?: NotificationRefs;
  /** The occurrence: the same one never notifies a person twice. Left out: always new. */
  occurrence?: string | undefined;
  requestId?: string | undefined;
  actorUserId?: string | null | undefined;
}

export interface PendingEmail {
  id: string;
  workspaceId: string;
  userId: string;
  type: string;
  refs: unknown;
}

/**
 * The one way to tell members about something (NOT-01, NOT-02, ADR-0067): a row for the bell, and
 * the email when its type has one and the member wants it. Call it after the transaction that
 * caused it committed. It never throws: what happened must not fail because telling people did.
 */
@Injectable()
export class Notifier {
  constructor(
    private readonly prisma: PrismaService,
    private readonly dispatcher: NotificationDispatcher,
    @InjectPinoLogger(Notifier.name) private readonly logger: PinoLogger,
  ) {}

  /** False when nothing could be stored (the caller may try again with the same occurrence). */
  async notify(input: NotifyInput): Promise<boolean> {
    const { workspaceId, type } = input;
    try {
      const members = await this.prisma.workspaceMember.findMany({
        where: {
          workspaceId,
          userId: { in: [...new Set(input.userIds)] },
          user: { deletedAt: null },
        },
        select: { userId: true, notificationPreferences: true },
      });
      if (members.length === 0) return true;
      const now = new Date();
      const refs = NotificationRefsSchema.parse(input.refs ?? {});
      const dedupeKey = `${type}:${input.occurrence ?? randomUUID()}`;
      const rows = await this.prisma.notification.createManyAndReturn({
        data: members.map((m) => ({
          workspaceId,
          userId: m.userId,
          type,
          refs,
          dedupeKey,
          emailRequestedAt: wantsEmail(
            type,
            parseNotificationPreferences(m.notificationPreferences),
          )
            ? now
            : null,
        })),
        skipDuplicates: true,
        select: {
          id: true,
          workspaceId: true,
          userId: true,
          type: true,
          refs: true,
          emailRequestedAt: true,
        },
      });
      for (const row of rows) {
        if (row.emailRequestedAt)
          await this.queueEmail(row, {
            requestId: input.requestId,
            actorUserId: input.actorUserId,
          });
      }
      return true;
    } catch (error) {
      this.logger.error({ err: error, workspaceId, type }, 'Could not store a notification');
      return false;
    }
  }

  /** Queues the email of a row and clears its marker. The job id drops a second enqueue. */
  async queueEmail(
    row: PendingEmail,
    ctx: { requestId?: string | undefined; actorUserId?: string | null | undefined } = {},
  ): Promise<boolean> {
    const refs = NotificationRefsSchema.parse(row.refs);
    const queued = await this.dispatcher.email(
      row.type as EmailedNotificationType,
      { type: 'user', id: row.userId },
      {
        workspaceId: row.workspaceId,
        requestId: ctx.requestId,
        actorUserId: ctx.actorUserId,
        campaignId: refs.campaignId,
        leadRunId: refs.leadRunId,
        mailboxId: refs.mailboxId,
        taskId: refs.taskId,
        supportSessionId: refs.supportSessionId,
        jobId: jobId('ntf', row.id),
      },
    );
    if (queued) {
      await this.prisma.notification.updateMany({
        where: { id: row.id, workspaceId: row.workspaceId },
        data: { emailRequestedAt: null },
      });
    }
    return queued;
  }
}
