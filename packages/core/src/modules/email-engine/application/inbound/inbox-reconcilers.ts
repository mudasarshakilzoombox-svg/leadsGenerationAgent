import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../../platform/jobs/reconciler.js';
import { InboxJobs } from '../../infrastructure/inbox-jobs.js';

/** Lag past which a connected mailbox is re-enqueued and reported (06 §9: 15 min). */
export const SYNC_LAG_MS = 15 * 60_000;
const BATCH = 100;

/**
 * `inbox-sync-lag` (06 §9, ADR-0063): CONNECTED mailboxes not synced for 15 minutes (a lost job,
 * a stopped dispatcher) are enqueued again and logged as `inbox_sync_lag`, which the alert on
 * sync lag watches (12 §5). Mailboxes in their failure backoff are left to it.
 */
@Injectable()
export class InboxSyncLagReconciler implements Reconciler {
  readonly key = 'inbox-sync-lag';
  readonly description = 'Re-enqueue connected mailboxes whose inbox sync is late';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: InboxJobs,
    @InjectPinoLogger(InboxSyncLagReconciler.name) private readonly logger: PinoLogger,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = new Date();
    const cutoff = new Date(now.getTime() - SYNC_LAG_MS);
    const late = await this.prisma.inboxConnection.findMany({
      where: {
        deletedAt: null,
        status: 'CONNECTED',
        providerConnectionId: { not: null },
        workspace: { deletedAt: null },
        AND: [
          {
            OR: [
              { lastSyncedAt: { lt: cutoff } },
              { lastSyncedAt: null, createdAt: { lt: cutoff } },
            ],
          },
          { OR: [{ syncRetryAt: null }, { syncRetryAt: { lte: now } }] },
        ],
      },
      orderBy: [{ lastSyncedAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
      take: BATCH,
      select: { id: true, workspaceId: true, lastSyncedAt: true },
    });
    for (const m of late) {
      this.logger.warn(
        {
          workspaceId: m.workspaceId,
          mailboxId: m.id,
          lagSeconds: m.lastSyncedAt
            ? Math.round((now.getTime() - m.lastSyncedAt.getTime()) / 1000)
            : null,
        },
        'inbox_sync_lag',
      );
    }
    const acted = await this.jobs.enqueueSync(
      late.map((m) => ({ workspaceId: m.workspaceId, mailboxId: m.id })),
      'reconciler',
      now,
    );
    return { examined: late.length, acted };
  }
}
