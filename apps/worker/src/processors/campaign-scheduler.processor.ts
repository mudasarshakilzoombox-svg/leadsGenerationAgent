import { Injectable } from '@nestjs/common';
import { JOB_NAMES } from '@lga/contracts';
import { CampaignScheduler } from '@lga/core';
import { type Job, UnrecoverableError } from 'bullmq';

/**
 * `campaign.schedule-tick` on `campaign-scheduler` (SND-01, ADR-0060): every minute, retry none
 * (the next tick is the retry). Single-flight through the scheduler's own Valkey lock.
 */
@Injectable()
export class CampaignSchedulerProcessor {
  constructor(private readonly scheduler: CampaignScheduler) {}

  async handle(job: Job): Promise<unknown> {
    if (job.name !== JOB_NAMES.campaignScheduleTick) {
      throw new UnrecoverableError(`Unknown job "${job.name}" on the campaign-scheduler queue`);
    }
    return this.scheduler.tick();
  }
}
