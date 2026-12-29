import { Injectable } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { createJobEnvelope, jobId } from '../../../queue/jobs.js';
import { QueueRegistry } from '../../../queue/queue.module.js';

/** A mailbox to sync: ids only (AGENTS.md rule 6). */
export interface SyncRef {
  workspaceId: string;
  mailboxId: string;
}

const OPTIONS = {
  // A failed read backs off in PostgreSQL (`sync_retry_at`); BullMQ retries only what threw.
  attempts: 3,
  backoff: { type: 'exponential', delay: 30_000 },
  removeOnComplete: { age: 3_600, count: 1_000 },
  removeOnFail: { age: 7 * 86_400 },
} as const;

/**
 * Producer of `inbox.sync` (ADR-0063). One job per mailbox per minute: the id
 * `sync_{mailboxId}_{minuteBucket}` (06 §4) makes a dispatcher and a reconciler that pick the same
 * mailbox in the same minute enqueue it once.
 */
@Injectable()
export class InboxJobs {
  constructor(
    private readonly queues: QueueRegistry,
    @InjectPinoLogger(InboxJobs.name) private readonly logger: PinoLogger,
  ) {}

  async enqueueSync(
    refs: readonly SyncRef[],
    requestId: string,
    now: Date = new Date(),
  ): Promise<number> {
    if (refs.length === 0) return 0;
    const bucket = Math.floor(now.getTime() / 60_000);
    try {
      await this.queues.get(QUEUE_NAMES.inbox).addBulk(
        refs.map((r) => ({
          name: JOB_NAMES.inboxSync,
          data: createJobEnvelope({
            workspaceId: r.workspaceId,
            requestId,
            actorUserId: null,
            entity: { type: 'inbox_connection', id: r.mailboxId },
          }),
          opts: { jobId: jobId('sync', r.mailboxId, bucket), ...OPTIONS },
        })),
      );
      return refs.length;
    } catch (error) {
      this.logger.error({ err: error, mailboxes: refs.length }, 'Inbox sync enqueue failed');
      return 0;
    }
  }

  /**
   * `reply.classify` for stored inbound messages (INB-02, ADR-0065), after their transaction
   * committed. The id `cls_{messageId}` makes a replay one job; the reconciler passes a bucket so
   * a job that failed for good can run again. Never throws: the reconciler finds lost messages.
   */
  async enqueueClassify(
    refs: readonly { workspaceId: string; messageId: string }[],
    requestId: string,
    bucket?: number,
  ): Promise<number> {
    if (refs.length === 0) return 0;
    try {
      await this.queues.get(QUEUE_NAMES.inbox).addBulk(
        refs.map((r) => ({
          name: JOB_NAMES.replyClassify,
          data: createJobEnvelope({
            workspaceId: r.workspaceId,
            requestId,
            actorUserId: null,
            entity: { type: 'message', id: r.messageId },
          }),
          opts: {
            jobId:
              bucket === undefined ? jobId('cls', r.messageId) : jobId('cls', r.messageId, bucket),
            ...OPTIONS,
          },
        })),
      );
      return refs.length;
    } catch (error) {
      this.logger.error({ err: error, messages: refs.length }, 'Reply classify enqueue failed');
      return 0;
    }
  }
}
