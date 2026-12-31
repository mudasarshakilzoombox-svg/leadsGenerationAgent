import { Injectable } from '@nestjs/common';
import { JOB_NAMES, JobEnvelopeSchema, QUEUE_NAMES } from '@lga/contracts';
import { BillingUpkeep, BillingWebhooks, UsageAlerts } from '@lga/core';
import { type Job, UnrecoverableError } from 'bullmq';

/** Payment webhooks and the billing clock (P5.2, ADR-0069). */
@Injectable()
export class BillingProcessor {
  constructor(
    private readonly webhooks: BillingWebhooks,
    private readonly upkeep: BillingUpkeep,
    private readonly alerts: UsageAlerts,
  ) {}

  /** `webhooks`: applies one stored event by asking the provider for the real state. */
  async handleWebhook(job: Job): Promise<unknown> {
    const { entity } = JobEnvelopeSchema.parse(job.data);
    if (job.name !== JOB_NAMES.webhookProcess) {
      throw new UnrecoverableError(`Unknown job "${job.name}" on queue ${QUEUE_NAMES.webhooks}`);
    }
    return this.webhooks.process(entity.id);
  }

  /** `billing`: scheduled passes, one at a time. */
  async handleUpkeep(job: Job): Promise<unknown> {
    switch (job.name) {
      case JOB_NAMES.billingTrialExpiry:
        return this.upkeep.trialExpiry();
      case JOB_NAMES.billingPeriodRollover:
        return this.upkeep.periodRollover();
      case JOB_NAMES.billingUsageAlerts:
        return this.alerts.run();
      case JOB_NAMES.billingReconcile:
        return this.upkeep.reconcile();
      default:
        throw new UnrecoverableError(`Unknown job "${job.name}" on queue ${QUEUE_NAMES.billing}`);
    }
  }
}
