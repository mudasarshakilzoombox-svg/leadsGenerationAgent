import { Injectable } from '@nestjs/common';
import { JOB_NAMES, JobEnvelopeSchema, QUEUE_NAMES } from '@lga/contracts';
import { DiscoveryDeferred, DiscoveryRunner, Fairness, fairnessDelayMs } from '@lga/core';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';

/** The lease outlives one company step comfortably; it is renewed by each new delivery. */
const LEASE_MS = 15 * 60 * 1000;

/**
 * `discovery` queue (06-background-jobs §2, ADR-0047): `discovery.run`, at most one running per
 * workspace. Idempotent per run (it resumes from `companies_processed`). A provider rate limit
 * delays the job without using an attempt; when the last attempt fails on an outage, the run is
 * marked FAILED with its partial results kept.
 */
@Injectable()
export class DiscoveryProcessor {
  constructor(
    private readonly runner: DiscoveryRunner,
    private readonly fairness: Fairness,
  ) {}

  async handle(job: Job, token?: string): Promise<unknown> {
    if (job.name !== JOB_NAMES.discoveryRun)
      throw new UnrecoverableError(`Unknown job "${job.name}" on queue ${QUEUE_NAMES.discovery}`);
    const envelope = JobEnvelopeSchema.parse(job.data);
    if (envelope.entity.type !== 'discovery_run' || !envelope.workspaceId)
      throw new UnrecoverableError('discovery.run needs a workspace and a discovery_run entity');
    const ref = {
      workspaceId: envelope.workspaceId,
      runId: envelope.entity.id,
      actorUserId: envelope.actorUserId,
      requestId: envelope.requestId,
    };
    const holder = `discovery_${ref.runId}`;
    if (!(await this.fairness.acquire(QUEUE_NAMES.discovery, ref.workspaceId, holder, LEASE_MS))) {
      // Another discovery of this workspace is running: wait without using an attempt.
      await job.moveToDelayed(Date.now() + fairnessDelayMs(), token);
      throw new DelayedError();
    }
    const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    try {
      return { outcome: await this.runner.run(ref) };
    } catch (error) {
      if (error instanceof DiscoveryDeferred) {
        // The provider asked us to slow down: resume later from where the run stopped.
        await job.moveToDelayed(Date.now() + Math.max(5, error.retryAfterSeconds) * 1000, token);
        throw new DelayedError();
      }
      if (finalAttempt || error instanceof UnrecoverableError)
        await this.runner.fail(ref, 'PROVIDER_UNAVAILABLE');
      throw error;
    } finally {
      await this.fairness.release(QUEUE_NAMES.discovery, ref.workspaceId, holder);
    }
  }
}
