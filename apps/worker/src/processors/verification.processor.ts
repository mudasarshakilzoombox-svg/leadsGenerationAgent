import { Injectable } from '@nestjs/common';
import { JOB_NAMES, JobEnvelopeSchema, QUEUE_NAMES } from '@lga/contracts';
import {
  Fairness,
  fairnessDelayMs,
  ScoringJobs,
  VerificationJobs,
  VerificationRunner,
} from '@lga/core';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';

/** One batch of 100 checks fits comfortably; each contact renews the lease. */
const LEASE_MS = 10 * 60 * 1000;

/**
 * `verification` queue (06-background-jobs §2, ADR-0050): `verify.batch` works through the
 * workspace's pending verification markers, one job per workspace at a time (the fairness lease),
 * so the same address is never checked twice at once. While contacts are still pending, the next
 * batch is enqueued; when the last attempt fails, the pending markers are cleared (reservations
 * of a failed call were already released).
 */
@Injectable()
export class VerificationProcessor {
  constructor(
    private readonly runner: VerificationRunner,
    private readonly jobs: VerificationJobs,
    private readonly fairness: Fairness,
    private readonly scoring: ScoringJobs,
  ) {}

  async handle(job: Job, token?: string): Promise<unknown> {
    if (job.name !== JOB_NAMES.verifyBatch)
      throw new UnrecoverableError(
        `Unknown job "${job.name}" on queue ${QUEUE_NAMES.verification}`,
      );
    const envelope = JobEnvelopeSchema.parse(job.data);
    if (envelope.entity.type !== 'workspace' || !envelope.workspaceId)
      throw new UnrecoverableError('verify.batch needs a workspace entity');
    const ref = {
      workspaceId: envelope.workspaceId,
      actorUserId: envelope.actorUserId,
      requestId: envelope.requestId,
    };
    const holder = `verify_${job.id ?? 'job'}`;
    const queue = QUEUE_NAMES.verification;
    if (!(await this.fairness.acquire(queue, ref.workspaceId, holder, LEASE_MS))) {
      await job.moveToDelayed(Date.now() + fairnessDelayMs(), token);
      throw new DelayedError();
    }
    const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    try {
      const result = await this.runner.run(ref, async () => {
        await this.fairness.acquire(queue, ref.workspaceId, holder, LEASE_MS);
      });
      if (result.more) await this.jobs.enqueue(ref);
      if (result.verified + result.fresh > 0) {
        // Email status is part of the lead score (data quality, ADR-0052).
        await this.scoring.enqueue(ref);
      }
      return result;
    } catch (error) {
      if (finalAttempt || error instanceof UnrecoverableError) await this.runner.giveUp(ref);
      throw error;
    } finally {
      await this.fairness.release(queue, ref.workspaceId, holder);
    }
  }
}
