import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { Reconciler, ReconcileResult } from '../../../platform/jobs/reconciler.js';
import { Notifier } from './notifier.js';

const BATCH = 200;
const EMAIL_PENDING_AFTER_MS = 2 * 60_000;
/** After a day the email would be old news; the bell still has it. */
const EMAIL_GIVE_UP_MS = 86_400_000;
export const NOTIFICATION_RETENTION_DAYS = 90;
const PURGE_BATCH = 5_000;

/** `notification-email-pending` (06 §9, ADR-0067): emails lost between the commit and the queue. */
@Injectable()
export class NotificationEmailPendingReconciler implements Reconciler {
  readonly key = 'notification-email-pending';
  readonly description = 'Queue notification emails that were requested but not queued';

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifier: Notifier,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = Date.now();
    await this.prisma.notification.updateMany({
      where: { emailRequestedAt: { lt: new Date(now - EMAIL_GIVE_UP_MS) } },
      data: { emailRequestedAt: null },
    });
    const rows = await this.prisma.notification.findMany({
      where: { emailRequestedAt: { lt: new Date(now - EMAIL_PENDING_AFTER_MS) } },
      orderBy: { emailRequestedAt: 'asc' },
      take: BATCH,
      select: { id: true, workspaceId: true, userId: true, type: true, refs: true },
    });
    let acted = 0;
    for (const row of rows) if (await this.notifier.queueEmail(row)) acted++;
    return { examined: rows.length, acted };
  }
}

/** `notifications-purge` (ADR-0067): notifications older than 90 days. */
@Injectable()
export class NotificationsPurgeReconciler implements Reconciler {
  readonly key = 'notifications-purge';
  readonly description = 'Delete notifications older than 90 days';

  constructor(private readonly prisma: PrismaService) {}

  async run(): Promise<ReconcileResult> {
    const before = new Date(Date.now() - NOTIFICATION_RETENTION_DAYS * 86_400_000);
    const rows = await this.prisma.notification.findMany({
      where: { createdAt: { lt: before } },
      orderBy: { createdAt: 'asc' },
      take: PURGE_BATCH,
      select: { id: true },
    });
    if (rows.length === 0) return { examined: 0, acted: 0 };
    const { count } = await this.prisma.notification.deleteMany({
      where: { id: { in: rows.map((r) => r.id) } },
    });
    return { examined: rows.length, acted: count };
  }
}
