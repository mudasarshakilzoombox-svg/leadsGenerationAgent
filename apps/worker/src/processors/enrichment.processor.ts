import { Injectable } from '@nestjs/common';
import { JOB_NAMES, JobEnvelopeSchema, QUEUE_NAMES } from '@lga/contracts';
import {
  type EnrichmentKind,
  EnrichmentJobs,
  EnrichmentRunner,
  Fairness,
  fairnessDelayMs,
  ScoringJobs,
} from '@lga/core';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';

/** A research batch (10 homepages, each fetched and read by the model) fits comfortably. */
const LEASE_MS = 10 * 60 * 1000;

const KIND_OF_JOB: Readonly<Record<string, EnrichmentKind>> = {
  [JOB_NAMES.enrichContact]: 'find-email',
  [JOB_NAMES.enrichCompany]: 'company',
  [JOB_NAMES.researchCompany]: 'research',
};

/**
 * `enrichment` queue (06-background-jobs §2, ADR-0050): `enrich.contact` (find emails),
 * `enrich.company` (firmographics) and `research.company` (homepage facts). One job per kind per
 * workspace runs at a time (a fairness lease per kind), so a company is never researched twice at
 * once. While records are still pending, the next batch is enqueued; when the last attempt fails,
 * the markers are cleared (research reservations of a failed company were already released).
 */
@Injectable()
export class EnrichmentProcessor {
  constructor(
    private readonly runner: EnrichmentRunner,
    private readonly jobs: EnrichmentJobs,
    private readonly fairness: Fairness,
    private readonly scoring: ScoringJobs,
  ) {}

  async handle(job: Job, token?: string): Promise<unknown> {
    const kind = KIND_OF_JOB[job.name];
    if (!kind)
      throw new UnrecoverableError(`Unknown job "${job.name}" on queue ${QUEUE_NAMES.enrichment}`);
    const envelope = JobEnvelopeSchema.parse(job.data);
    if (envelope.entity.type !== 'workspace' || !envelope.workspaceId)
      throw new UnrecoverableError(`${job.name} needs a workspace entity`);
    const ref = {
      workspaceId: envelope.workspaceId,
      actorUserId: envelope.actorUserId,
      requestId: envelope.requestId,
    };
    const lease = `${QUEUE_NAMES.enrichment}-${kind}`;
    const holder = `enrich_${job.id ?? 'job'}`;
    if (!(await this.fairness.acquire(lease, ref.workspaceId, holder, LEASE_MS))) {
      await job.moveToDelayed(Date.now() + fairnessDelayMs(), token);
      throw new DelayedError();
    }
    const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    const keepAlive = async () => {
      await this.fairness.acquire(lease, ref.workspaceId, holder, LEASE_MS);
    };
    try {
      const result =
        kind === 'find-email'
          ? await this.runner.findEmails(ref, keepAlive)
          : kind === 'company'
            ? await this.runner.enrichCompanies(ref, keepAlive)
            : await this.runner.research(ref, { finalAttempt }, keepAlive);
      if (result.more) await this.jobs.enqueue(kind, ref);
      if (kind !== 'research') {
        // Found emails and company fields are part of the lead score (ADR-0052).
        await this.scoring.enqueue(ref);
      }
      return result;
    } catch (error) {
      if (finalAttempt || error instanceof UnrecoverableError) await this.runner.giveUp(ref, kind);
      throw error;
    } finally {
      await this.fairness.release(lease, ref.workspaceId, holder);
    }
  }
}
