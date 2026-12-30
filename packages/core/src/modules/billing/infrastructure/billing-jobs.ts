import { Injectable } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { createJobEnvelope, jobId } from '../../../queue/jobs.js';
import { QueueRegistry } from '../../../queue/queue.module.js';

/** Enqueues `webhook.process` (ids only). A lost job is found by `webhook-events-pending`. */
@Injectable()
export class BillingJobs {
  constructor(
    private readonly queues: QueueRegistry,
    @InjectPinoLogger(BillingJobs.name) private readonly logger: PinoLogger,
  ) {}

  async processWebhook(webhookEventId: string, attempt?: string): Promise<void> {
    const envelope = createJobEnvelope({
      workspaceId: null,
      requestId: 'webhook',
      actorUserId: null,
      entity: { type: 'webhook_event', id: webhookEventId },
    });
    try {
      await this.queues.get(QUEUE_NAMES.webhooks).add(JOB_NAMES.webhookProcess, envelope, {
        jobId: jobId('wh', webhookEventId, ...(attempt ? [attempt] : [])),
        attempts: 5,
        backoff: { type: 'exponential', delay: 5_000 },
        removeOnComplete: { count: 1_000 },
        removeOnFail: { count: 5_000 },
      });
    } catch (error) {
      this.logger.error({ err: error, webhookEventId }, 'Could not enqueue a webhook');
    }
  }
}
