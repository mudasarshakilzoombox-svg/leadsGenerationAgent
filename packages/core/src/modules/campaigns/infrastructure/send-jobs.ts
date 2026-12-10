import { Injectable } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { createJobEnvelope, jobId } from '../../../queue/jobs.js';
import { QueueRegistry } from '../../../queue/queue.module.js';

/**
 * `email-send` options (06 §4, ADR-0060). A job retries only when the worker failed before or
 * around the claim (database, crash): the provider is called at most once per claim, and an
 * uncertain send is never retried (the stuck-send reconciler decides).
 */
const OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 60_000 },
  removeOnComplete: { age: 86_400, count: 10_000 },
  removeOnFail: { age: 14 * 86_400 },
} as const;

export interface ScheduledSend {
  workspaceId: string;
  recipientId: string;
  stepId: string;
  slot: Date;
}

/**
 * Enqueues `email.send` after the scheduler's commit, delayed to the slot. Ids only. The job id
 * includes the slot, so a rescheduled send is a new job; exactly-once comes from PostgreSQL
 * (`messages_exactly_once_key`), not from the job id.
 */
@Injectable()
export class SendJobs {
  constructor(
    private readonly queues: QueueRegistry,
    @InjectPinoLogger(SendJobs.name) private readonly logger: PinoLogger,
  ) {}

  static jobIdFor(send: Pick<ScheduledSend, 'recipientId' | 'stepId' | 'slot'>): string {
    return jobId('send', send.recipientId, send.stepId, send.slot.getTime());
  }

  async enqueueMany(sends: readonly ScheduledSend[], now: Date = new Date()): Promise<number> {
    if (sends.length === 0) return 0;
    try {
      await this.queues.get(QUEUE_NAMES.emailSend).addBulk(
        sends.map((s) => ({
          name: JOB_NAMES.emailSend,
          data: createJobEnvelope({
            workspaceId: s.workspaceId,
            requestId: 'scheduler',
            actorUserId: null,
            entity: { type: 'campaign_recipient', id: s.recipientId },
            args: { stepId: s.stepId },
          }),
          opts: {
            jobId: SendJobs.jobIdFor(s),
            delay: Math.max(0, s.slot.getTime() - now.getTime()),
            ...OPTIONS,
          },
        })),
      );
      return sends.length;
    } catch (error) {
      this.logger.error(
        { err: error, sends: sends.length },
        'Send enqueue failed; email-send-orphans will reschedule',
      );
      return 0;
    }
  }
}
