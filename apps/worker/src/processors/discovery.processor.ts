import { Injectable } from '@nestjs/common';
import { JOB_NAMES, JobEnvelopeSchema, QUEUE_NAMES } from '@lga/contracts';
import {
  DiscoveryDeferred,
  DiscoveryRunner,
  Fairness,
  fairnessDelayMs,
  ImportRunner,
  LeadRunAdvancer,
} from '@lga/core';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';

/** The lease outlives one company step comfortably; it is renewed by each new delivery. */
const LEASE_MS = 15 * 60 * 1000;

/**
 * `discovery` queue (06-background-jobs §2, ADR-0047, ADR-0048, ADR-0064): `discovery.run` and
 * `import.process`, at most one of them running per workspace (one shared lease), and the short
 * `campaign.lead-run` advances. Idempotent per run (it resumes from `companies_processed`). A provider rate limit
 * delays the job without using an attempt; when the last attempt fails on an outage, the run is
 * marked FAILED with its partial results kept.
 */
@Injectable()
export class DiscoveryProcessor {
  constructor(
    private readonly runner: DiscoveryRunner,
    private readonly imports: ImportRunner,
    private readonly fairness: Fairness,
    private readonly leadRuns: LeadRunAdvancer,
  ) {}

  async handle(job: Job, token?: string): Promise<unknown> {
    if (job.name === JOB_NAMES.importProcess) return this.handleImport(job, token);
    if (job.name === JOB_NAMES.campaignLeadRun) return this.handleLeadRun(job);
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

  /**
   * `campaign.lead-run` (CAM-13, CAM-14, ADR-0064): advances one campaign lead run. Short and
   * idempotent; it takes no fairness lease (it never calls a provider itself).
   */
  private async handleLeadRun(job: Job): Promise<unknown> {
    const envelope = JobEnvelopeSchema.parse(job.data);
    if (envelope.entity.type !== 'campaign_lead_run' || !envelope.workspaceId)
      throw new UnrecoverableError(
        'campaign.lead-run needs a workspace and a campaign_lead_run entity',
      );
    return {
      outcome: await this.leadRuns.advance(
        envelope.workspaceId,
        envelope.entity.id,
        envelope.requestId,
      ),
    };
  }

  /**
   * `import.process` (DISC-04, ADR-0048): idempotent per import (it resumes from
   * `rows_processed`); when the last attempt fails, the import is marked FAILED and its rows
   * imported so far are kept.
   */
  private async handleImport(job: Job, token?: string): Promise<unknown> {
    const envelope = JobEnvelopeSchema.parse(job.data);
    if (envelope.entity.type !== 'import_batch' || !envelope.workspaceId)
      throw new UnrecoverableError('import.process needs a workspace and an import_batch entity');
    const ref = {
      workspaceId: envelope.workspaceId,
      importId: envelope.entity.id,
      actorUserId: envelope.actorUserId,
      requestId: envelope.requestId,
    };
    const holder = `import_${ref.importId}`;
    if (!(await this.fairness.acquire(QUEUE_NAMES.discovery, ref.workspaceId, holder, LEASE_MS))) {
      await job.moveToDelayed(Date.now() + fairnessDelayMs(), token);
      throw new DelayedError();
    }
    const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    try {
      return { outcome: await this.imports.run(ref) };
    } catch (error) {
      if (finalAttempt || error instanceof UnrecoverableError)
        await this.imports.fail(ref, 'FAILED');
      throw error;
    } finally {
      await this.fairness.release(QUEUE_NAMES.discovery, ref.workspaceId, holder);
    }
  }
}
