import { Injectable } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { createJobEnvelope, jobId } from '../../../queue/jobs.js';
import { QueueRegistry } from '../../../queue/queue.module.js';

const KEEP = {
  removeOnComplete: { age: 86_400, count: 5_000 },
  removeOnFail: { age: 14 * 86_400 },
} as const;

export interface ReplyJobRef {
  workspaceId: string;
  replyId: string;
  actorUserId: string | null;
  requestId: string;
}

export interface SuggestJobRef {
  workspaceId: string;
  suggestionId: string;
  actorUserId: string | null;
  requestId: string;
}

/**
 * Producers of `email.reply` (INB-04) and `reply.suggest` (INB-05, ADR-0066), always after the
 * row's transaction committed; ids only. One stable job id per row; the reconcilers pass a bucket
 * so a job that ended does not swallow theirs. Never throws: the reconcilers find lost rows.
 */
@Injectable()
export class ReplyJobs {
  constructor(
    private readonly queues: QueueRegistry,
    @InjectPinoLogger(ReplyJobs.name) private readonly logger: PinoLogger,
  ) {}

  async enqueueReply(ref: ReplyJobRef, bucket?: number): Promise<boolean> {
    try {
      await this.queues.get(QUEUE_NAMES.emailSend).add(
        JOB_NAMES.emailReply,
        createJobEnvelope({
          workspaceId: ref.workspaceId,
          requestId: ref.requestId,
          actorUserId: ref.actorUserId,
          entity: { type: 'conversation_reply', id: ref.replyId },
        }),
        {
          jobId: jobId('reply', ref.replyId, ...(bucket === undefined ? [] : [bucket])),
          // Retries only what failed before the provider call (as `email.send`). A person waits.
          attempts: 3,
          backoff: { type: 'exponential', delay: 5_000 },
          ...KEEP,
        },
      );
      return true;
    } catch (error) {
      this.logger.error(
        { err: error, workspaceId: ref.workspaceId, replyId: ref.replyId },
        'Reply enqueue failed; reply-send-pending will retry',
      );
      return false;
    }
  }

  async enqueueSuggest(ref: SuggestJobRef, bucket?: number): Promise<boolean> {
    try {
      await this.queues.get(QUEUE_NAMES.ai).add(
        JOB_NAMES.replySuggest,
        createJobEnvelope({
          workspaceId: ref.workspaceId,
          requestId: ref.requestId,
          actorUserId: ref.actorUserId,
          entity: { type: 'reply_suggestion', id: ref.suggestionId },
        }),
        {
          jobId: jobId('suggest', ref.suggestionId, ...(bucket === undefined ? [] : [bucket])),
          // Someone is looking at the composer: fail early instead of retrying for minutes.
          attempts: 2,
          backoff: { type: 'fixed', delay: 3_000 },
          ...KEEP,
        },
      );
      return true;
    } catch (error) {
      this.logger.error(
        { err: error, workspaceId: ref.workspaceId, suggestionId: ref.suggestionId },
        'Suggestion enqueue failed; reply-suggestion-stuck will retry',
      );
      return false;
    }
  }
}
