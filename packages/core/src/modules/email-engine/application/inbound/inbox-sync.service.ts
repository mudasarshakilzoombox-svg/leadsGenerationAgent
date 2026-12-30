import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../../../config/config.module.js';
import type { BaseServerEnv } from '../../../../config/env.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { reportError } from '../../../../observability/sentry.js';
import { valkeyKey } from '../../../../queue/jobs.js';
import { REDIS } from '../../../../redis/redis.module.js';
import { createTenantClient } from '../../../../tenancy/tenant-client.js';
import { READ_ONLY_SYNC_DAYS } from '../../../billing/domain/index.js';
import { InboxReadError, MailboxReader } from '../../../mailboxes/index.js';
import { syncRetryDelayMs } from '../../domain/inbound.js';
import { InboxJobs } from '../../infrastructure/inbox-jobs.js';
import { InboundProcessor } from './inbound-processor.js';

// Inbox sync (PRD SND-04, INB-01 AC1, 07 §7.1, ADR-0014, ADR-0063): a dispatcher every minute
// picks the mailboxes whose last sync is older than 3 minutes; `inbox.sync` reads each one in
// batches under a per-mailbox lock, processes every message, then stores the cursor. Polling
// only (AD-14). Reply sync is essential: never blocked by credits, standing or a paused mailbox.

/** Mailbox statuses that sync: all but DISCONNECTED (no working login). */
export const SYNCABLE_STATUSES = ['CONNECTED', 'PAUSED', 'ERROR'] as const;
/** A mailbox syncs again after this long (ADR-0014: ~3 minutes, ≤ 5 min SLO). */
export const SYNC_INTERVAL_MS = 3 * 60_000;
/** Mailboxes per dispatch (06 §8: ≤ 50 per minute, oldest first). */
export const DISPATCH_BATCH = 50;
/** Messages per read and reads per job: at most 200 messages per run (07 §7.1). */
const READ_LIMIT = 50;
const MAX_READS = 4;
/** A lost cursor restarts this far back (07 §7.1). */
const RESYNC_WINDOW_MS = 3 * 86_400_000;
const LOCK_TTL_MS = 5 * 60_000;
const RELEASE =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export interface SyncReport {
  outcome: 'synced' | 'skipped' | 'locked' | 'failed';
  stored: number;
  duplicates: number;
  reads: number;
  resynced: boolean;
  code?: string;
}

const mailboxSelect = {
  id: true,
  workspaceId: true,
  provider: true,
  providerConnectionId: true,
  syncCursor: true,
  emailNormalized: true,
  status: true,
} as const;

@Injectable()
export class InboxSync {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reader: MailboxReader,
    private readonly processor: InboundProcessor,
    private readonly jobs: InboxJobs,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
    @InjectPinoLogger(InboxSync.name) private readonly logger: PinoLogger,
  ) {}

  /** `inbox.sync-dispatch`: enqueue the mailboxes that are due, oldest first. */
  async dispatch(now: Date = new Date()): Promise<number> {
    // System sweep across workspaces (ids only); each sync narrows to its workspace.
    const due = await this.prisma.inboxConnection.findMany({
      where: {
        deletedAt: null,
        status: { in: [...SYNCABLE_STATUSES] },
        providerConnectionId: { not: null },
        workspace: { deletedAt: null },
        // A read-only workspace is still read for 14 days, then sync stops (10-billing §4).
        NOT: {
          workspace: {
            status: 'READ_ONLY',
            readOnlySince: { lt: new Date(now.getTime() - READ_ONLY_SYNC_DAYS * 86_400_000) },
          },
        },
        AND: [
          {
            OR: [
              { lastSyncedAt: null },
              { lastSyncedAt: { lt: new Date(now.getTime() - SYNC_INTERVAL_MS) } },
            ],
          },
          { OR: [{ syncRetryAt: null }, { syncRetryAt: { lte: now } }] },
        ],
      },
      orderBy: [{ lastSyncedAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
      take: DISPATCH_BATCH,
      select: { id: true, workspaceId: true },
    });
    return this.jobs.enqueueSync(
      due.map((m) => ({ workspaceId: m.workspaceId, mailboxId: m.id })),
      'inbox-dispatch',
      now,
    );
  }

  /** `inbox.sync` for one mailbox. Throws only for unexpected errors (the job retries). */
  async syncMailbox(
    workspaceId: string,
    mailboxId: string,
    now: Date = new Date(),
  ): Promise<SyncReport> {
    const report: SyncReport = {
      outcome: 'synced',
      stored: 0,
      duplicates: 0,
      reads: 0,
      resynced: false,
    };
    const lock = valkeyKey(this.env, 'lock', 'sync', mailboxId);
    const holder = randomUUID();
    if ((await this.redis.set(lock, holder, 'PX', LOCK_TTL_MS, 'NX')) !== 'OK') {
      return { ...report, outcome: 'locked' };
    }
    const db = createTenantClient(this.prisma, workspaceId);
    try {
      for (let read = 0; read < MAX_READS; read++) {
        const mailbox = await db.inboxConnection.findFirst({
          where: { id: mailboxId, workspaceId, deletedAt: null },
          select: mailboxSelect,
        });
        if (!mailbox || !(SYNCABLE_STATUSES as readonly string[]).includes(mailbox.status)) {
          return { ...report, outcome: report.reads ? 'synced' : 'skipped' };
        }
        let batch;
        try {
          batch = await this.reader.read(db, mailbox, {
            limit: READ_LIMIT,
            now,
            resyncSince: new Date(now.getTime() - RESYNC_WINDOW_MS),
          });
        } catch (error) {
          if (!(error instanceof InboxReadError)) throw error;
          await this.fail(db, mailbox, error.code, now);
          return { ...report, outcome: 'failed', code: error.code };
        }
        report.reads++;
        report.resynced ||= batch.resynced;
        for (const item of batch.items) {
          try {
            const result = await this.processor.process(mailbox, item, now);
            if (result.outcome === 'stored') {
              report.stored++;
              await this.jobs.enqueueClassify(
                [{ workspaceId, messageId: result.messageId }],
                'inbox-sync',
              );
            } else report.duplicates++;
          } catch (error) {
            // The cursor stays before this message: the next run tries it again (nothing is
            // skipped, so a reply is never lost). Repeated failures show as sync lag.
            reportError(error, {
              workspaceId,
              queue: 'inbox',
              jobName: 'inbox.sync',
              code: 'PROCESSING_FAILED',
            });
            await this.fail(db, mailbox, 'PROCESSING_FAILED', now);
            return { ...report, outcome: 'failed', code: 'PROCESSING_FAILED' };
          }
        }
        await this.reader.commit(db, mailbox, batch.cursor, new Date());
        if (!batch.more) break;
      }
      this.logger.info({ workspaceId, mailboxId, ...report }, 'inbox.synced');
      return report;
    } finally {
      await this.redis.eval(RELEASE, 1, lock, holder).catch(() => undefined);
    }
  }

  private async fail(
    db: ReturnType<typeof createTenantClient>,
    mailbox: { id: string; workspaceId: string },
    code: string,
    now: Date,
  ): Promise<void> {
    const failures = await this.reader.recordFailure(
      db,
      mailbox,
      code,
      (n) => new Date(now.getTime() + syncRetryDelayMs(n)),
    );
    this.logger.warn(
      { workspaceId: mailbox.workspaceId, mailboxId: mailbox.id, code, failures },
      'inbox.sync_failed',
    );
  }
}
