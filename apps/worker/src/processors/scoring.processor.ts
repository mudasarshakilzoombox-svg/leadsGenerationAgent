import { Injectable } from '@nestjs/common';
import { JOB_NAMES, JobEnvelopeSchema, QUEUE_NAMES } from '@lga/contracts';
import { Fairness, fairnessDelayMs, ScoringJobs, ScoringRunner } from '@lga/core';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';

/** One run (up to 20 batches of 500 leads) fits comfortably; each batch renews the lease. */
const LEASE_MS = 5 * 60 * 1000;

/**
 * `scoring` queue (06-background-jobs §2, ADR-0052): `score.lead` scores the workspace's pending
 * leads, one job per workspace at a time (the fairness lease). While leads are still pending, the
 * next run is enqueued. A failed run leaves the markers in place; the `scoring-pending`
 * reconciler queues the workspace again.
 */
@Injectable()
export class ScoringProcessor {
  constructor(
    private readonly runner: ScoringRunner,
    private readonly jobs: ScoringJobs,
    private readonly fairness: Fairness,
  ) {}

  async handle(job: Job, token?: string): Promise<unknown> {
    if (job.name !== JOB_NAMES.scoreLead)
      throw new UnrecoverableError(`Unknown job "${job.name}" on queue ${QUEUE_NAMES.scoring}`);
    const envelope = JobEnvelopeSchema.parse(job.data);
    if (envelope.entity.type !== 'workspace' || !envelope.workspaceId)
      throw new UnrecoverableError('score.lead needs a workspace entity');
    const ref = {
      workspaceId: envelope.workspaceId,
      actorUserId: envelope.actorUserId,
      requestId: envelope.requestId,
    };
    const holder = `score_${job.id ?? 'job'}`;
    const queue = QUEUE_NAMES.scoring;
    if (!(await this.fairness.acquire(queue, ref.workspaceId, holder, LEASE_MS))) {
      await job.moveToDelayed(Date.now() + fairnessDelayMs(), token);
      throw new DelayedError();
    }
    try {
      const result = await this.runner.run(ref, async () => {
        await this.fairness.acquire(queue, ref.workspaceId, holder, LEASE_MS);
      });
      if (result.more) await this.jobs.enqueue(ref);
      return result;
    } finally {
      await this.fairness.release(queue, ref.workspaceId, holder);
    }
  }
}
