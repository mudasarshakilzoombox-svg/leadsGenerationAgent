import { Injectable } from '@nestjs/common';
import { JOB_NAMES, JobEnvelopeSchema, QUEUE_NAMES } from '@lga/contracts';
import { type AnalysisJobRef, AnalysisRunner, Fairness, fairnessDelayMs } from '@lga/core';
import { DelayedError, type Job, UnrecoverableError } from 'bullmq';

/** The fairness lease outlives the longest stage (crawl budget 150 s, extraction 90 s + retry). */
const LEASE_MS = 10 * 60 * 1000;

/**
 * `website` queue (06-background-jobs §2): `website.crawl` and `website.extract`, at most one
 * running per workspace. Both handlers are idempotent per analysis. When the last attempt of a
 * job fails unexpectedly, the analysis is marked FAILED (credits released) before the job fails.
 */
@Injectable()
export class WebsiteProcessor {
  constructor(
    private readonly runner: AnalysisRunner,
    private readonly fairness: Fairness,
  ) {}

  async handle(job: Job, token?: string): Promise<unknown> {
    const envelope = JobEnvelopeSchema.parse(job.data);
    if (envelope.entity.type !== 'website_analysis' || !envelope.workspaceId)
      throw new UnrecoverableError('website jobs need a workspace and a website_analysis entity');
    const ref: AnalysisJobRef = {
      workspaceId: envelope.workspaceId,
      analysisId: envelope.entity.id,
      actorUserId: envelope.actorUserId,
      requestId: envelope.requestId,
    };
    if (job.name !== JOB_NAMES.websiteCrawl && job.name !== JOB_NAMES.websiteExtract)
      throw new UnrecoverableError(`Unknown job "${job.name}" on queue ${QUEUE_NAMES.website}`);
    const stage = job.name === JOB_NAMES.websiteCrawl ? 'crawl' : 'extract';

    // One holder per analysis: its extract job may take over the lease the crawl job held.
    const holder = `analysis_${ref.analysisId}`;
    if (!(await this.fairness.acquire(QUEUE_NAMES.website, ref.workspaceId, holder, LEASE_MS))) {
      // Another analysis of this workspace is running: wait without using an attempt.
      await job.moveToDelayed(Date.now() + fairnessDelayMs(), token);
      throw new DelayedError();
    }
    const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    try {
      const outcome =
        stage === 'crawl'
          ? await this.runner.crawl(ref)
          : await this.runner.extract(ref, { finalAttempt });
      return { outcome };
    } catch (error) {
      // Out of attempts: the analysis fails with a clear code and its credits are released.
      if (finalAttempt || error instanceof UnrecoverableError)
        await this.runner.fail(
          ref,
          stage === 'crawl' ? 'SITE_UNREACHABLE' : 'AI_UNAVAILABLE',
          stage,
        );
      throw error;
    } finally {
      await this.fairness.release(QUEUE_NAMES.website, ref.workspaceId, holder);
    }
  }
}
