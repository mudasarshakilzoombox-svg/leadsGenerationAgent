import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { InboxJobs } from '../../email-engine/index.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import { REPLY_EXPIRES_MS } from '../domain/index.js';
import { ReplyJobs } from '../infrastructure/reply-jobs.js';
import { ReplyNotifier } from './reply-notifier.js';
import { ReplySuggester } from './reply-suggester.js';

/** Inbound mail without a classification after this long lost its job. */
const MISSING_AFTER_MS = 10 * 60_000;
const LOOKBACK_MS = 7 * 86_400_000;
const NOTIFY_AFTER_MS = 2 * 60_000;
const BATCH = 200;

/** `reply-classification-missing` (06 §9, ADR-0065): enqueues recent unclassified messages again. */
@Injectable()
export class ReplyClassificationMissingReconciler implements Reconciler {
  readonly key = 'reply-classification-missing';
  readonly description = 'Classify inbound messages whose classification job was lost';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: InboxJobs,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = Date.now();
    const missing = await this.prisma.message.findMany({
      where: {
        direction: 'INBOUND',
        createdAt: { gte: new Date(now - LOOKBACK_MS), lt: new Date(now - MISSING_AFTER_MS) },
        inboundKind: { not: null },
        // Redacted by an erasure: nothing left to read.
        bodyText: { not: null },
        classification: null,
        workspace: { deletedAt: null },
      },
      orderBy: { createdAt: 'asc' },
      take: BATCH,
      select: { id: true, workspaceId: true },
    });
    const acted = await this.jobs.enqueueClassify(
      missing.map((m) => ({ workspaceId: m.workspaceId, messageId: m.id })),
      'reconciler',
      // One extra try per hour, also after a job that failed for good.
      Math.floor(now / 3_600_000),
    );
    return { examined: missing.length, acted };
  }
}

/** `reply-task-notify` (ADR-0065): sends "New reply to answer" emails lost before the queue. */
@Injectable()
export class ReplyTaskNotifyReconciler implements Reconciler {
  readonly key = 'reply-task-notify';
  readonly description = 'Send reply notifications that were requested but not queued';

  constructor(private readonly notifier: ReplyNotifier) {}

  async run(): Promise<ReconcileResult> {
    const { examined, sent } = await this.notifier.flush({
      requestedBefore: new Date(Date.now() - NOTIFY_AFTER_MS),
    });
    return { examined, acted: sent };
  }
}

const REPLY_PENDING_AFTER_MS = 2 * 60_000;
const SUGGESTION_STUCK_AFTER_MS = 3 * 60_000;
const SUGGESTION_GIVE_UP_MS = 15 * 60_000;

/**
 * `reply-send-pending` (06 §9, INB-04, ADR-0066): replies still QUEUED without a message in the
 * mailbox lost their job and are enqueued again. After a day the claim marks them "not sent"
 * instead of surprising the person with an old answer. A reply whose message is SENDING belongs to
 * `email-send-stuck`.
 */
@Injectable()
export class ReplySendPendingReconciler implements Reconciler {
  readonly key = 'reply-send-pending';
  readonly description = 'Send inbox replies whose job was lost, or mark them as not sent';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: ReplyJobs,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = Date.now();
    // System sweep across workspaces (ids only); each reply is claimed in its own tenant.
    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; workspaceId: string; createdAt: Date }>
    >`
      SELECT r.id, r.workspace_id AS "workspaceId", r.created_at AS "createdAt"
      FROM conversation_replies r
      JOIN workspaces w ON w.id = r.workspace_id AND w.deleted_at IS NULL
      WHERE r.status = 'QUEUED' AND r.updated_at < ${new Date(now - REPLY_PENDING_AFTER_MS)}
        AND NOT EXISTS (
          SELECT 1 FROM messages m
          WHERE m.workspace_id = r.workspace_id AND m.reply_id = r.id
            AND m.direction = 'OUTBOUND' AND m.status <> 'FAILED')
      ORDER BY r.updated_at
      LIMIT ${BATCH}`;
    let acted = 0;
    for (const row of rows) {
      const queued = await this.jobs.enqueueReply(
        { workspaceId: row.workspaceId, replyId: row.id, actorUserId: null, requestId: this.key },
        Math.floor(now / 300_000),
      );
      if (queued) acted++;
      // The queue has been down for a day: say so without it.
      else if (now - row.createdAt.getTime() >= REPLY_EXPIRES_MS)
        acted += (
          await createTenantClient(this.prisma, row.workspaceId).conversationReply.updateMany({
            where: { id: row.id, workspaceId: row.workspaceId, status: 'QUEUED' },
            data: { status: 'FAILED', reasonCode: 'EXPIRED' },
          })
        ).count;
    }
    return { examined: rows.length, acted };
  }
}

/** `reply-suggestion-stuck` (06 §9, INB-05): runs lost suggestions again, then gives up. */
@Injectable()
export class ReplySuggestionStuckReconciler implements Reconciler {
  readonly key = 'reply-suggestion-stuck';
  readonly description = 'Run or give up suggested replies whose job stopped';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: ReplyJobs,
    private readonly suggester: ReplySuggester,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = Date.now();
    const rows = await this.prisma.replySuggestion.findMany({
      where: { status: 'PENDING', updatedAt: { lt: new Date(now - SUGGESTION_STUCK_AFTER_MS) } },
      orderBy: { updatedAt: 'asc' },
      take: BATCH,
      select: { id: true, workspaceId: true, createdAt: true },
    });
    let acted = 0;
    for (const row of rows) {
      const ref = { workspaceId: row.workspaceId, suggestionId: row.id };
      if (now - row.createdAt.getTime() >= SUGGESTION_GIVE_UP_MS) {
        await this.suggester.giveUp(ref);
        acted++;
      } else if (
        await this.jobs.enqueueSuggest(
          { ...ref, actorUserId: null, requestId: this.key },
          Math.floor(now / 300_000),
        )
      )
        acted++;
    }
    return { examined: rows.length, acted };
  }
}
