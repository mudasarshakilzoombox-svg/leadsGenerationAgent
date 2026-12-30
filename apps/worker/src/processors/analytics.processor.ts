import { Injectable } from '@nestjs/common';
import { JOB_NAMES, JobEnvelopeSchema, QUEUE_NAMES } from '@lga/contracts';
import { AnalyticsRollup } from '@lga/core';
import { type Job, UnrecoverableError } from 'bullmq';
import { z } from 'zod';

const ArgsSchema = z.strictObject({ pass: z.enum(['hourly', 'nightly']) });

/** `analytics.rollup` (ADR-0025, ADR-0068): one pass over the workspaces, one at a time. */
@Injectable()
export class AnalyticsProcessor {
  constructor(private readonly rollup: AnalyticsRollup) {}

  async handle(job: Job): Promise<unknown> {
    if (job.name !== JOB_NAMES.analyticsRollup) {
      throw new UnrecoverableError(`Unknown job "${job.name}" on queue ${QUEUE_NAMES.analytics}`);
    }
    const { pass } = ArgsSchema.parse(JobEnvelopeSchema.parse(job.data).args);
    return pass === 'nightly' ? this.rollup.nightly() : this.rollup.hourly();
  }
}
