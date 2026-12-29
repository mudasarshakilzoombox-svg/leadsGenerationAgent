import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { InboxJobs } from '../../email-engine/index.js';
import { ReplyNotifier } from './reply-notifier.js';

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
