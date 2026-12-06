import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { createJobEnvelope, jobId } from '../../../queue/jobs.js';
import { QueueRegistry } from '../../../queue/queue.module.js';

/** `standard` retry policy (06 §5): 5 attempts, exponential from 30 s. */
const OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 30_000 },
  removeOnComplete: { age: 86_400, count: 1_000 },
  removeOnFail: { age: 14 * 86_400 },
} as const;

export interface MailboxJobRef {
  workspaceId: string;
  actorUserId: string | null;
  requestId: string;
}

/**
 * Mailbox upkeep jobs on the `maintenance` queue (06 §2, ADR-0053). Payloads carry ids only.
 * Enqueue after commit; a failed enqueue is logged and the daily sweep catches up.
 */
@Injectable()
export class MailboxJobs {
  constructor(
    private readonly queues: QueueRegistry,
    @InjectPinoLogger(MailboxJobs.name) private readonly logger: PinoLogger,
  ) {}

  /**
   * `domain.dns-check` for one sending domain (on connect, daily, MBX-04 AC2). With `day`, at
   * most one job per domain and day.
   */
  async enqueueDnsCheck(
    ref: MailboxJobRef,
    sendingDomainId: string,
    day?: string,
  ): Promise<boolean> {
    try {
      await this.queues.get(QUEUE_NAMES.maintenance).add(
        JOB_NAMES.domainDnsCheck,
        createJobEnvelope({
          workspaceId: ref.workspaceId,
          requestId: ref.requestId,
          actorUserId: ref.actorUserId,
          entity: { type: 'sending_domain', id: sendingDomainId },
        }),
        { jobId: jobId('dns', sendingDomainId, day ?? randomUUID()), ...OPTIONS },
      );
      return true;
    } catch (error) {
      this.logger.error(
        { err: error, workspaceId: ref.workspaceId, sendingDomainId },
        'DNS check enqueue failed; the daily sweep will check it',
      );
      return false;
    }
  }

  /** `mailbox.health-check` for one mailbox (the daily sweep fans out per mailbox). */
  async enqueueHealthCheck(ref: MailboxJobRef, mailboxId: string, day: string): Promise<boolean> {
    try {
      await this.queues.get(QUEUE_NAMES.maintenance).add(
        JOB_NAMES.mailboxHealthCheck,
        createJobEnvelope({
          workspaceId: ref.workspaceId,
          requestId: ref.requestId,
          actorUserId: ref.actorUserId,
          entity: { type: 'inbox_connection', id: mailboxId },
        }),
        // One per mailbox per day: a second sweep the same day adds nothing.
        { jobId: jobId('mailbox-health', mailboxId, day), ...OPTIONS },
      );
      return true;
    } catch (error) {
      this.logger.error(
        { err: error, workspaceId: ref.workspaceId, mailboxId },
        'Mailbox health enqueue failed; the next sweep will retry',
      );
      return false;
    }
  }
}
