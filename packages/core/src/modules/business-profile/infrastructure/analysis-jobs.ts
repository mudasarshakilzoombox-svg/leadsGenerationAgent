import { Injectable } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { createJobEnvelope, jobId } from '../../../queue/jobs.js';
import { QueueRegistry } from '../../../queue/queue.module.js';

/** Retry policies (06-background-jobs §4): `standard` for the crawl, `ai` for the extraction. */
export const CRAWL_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 30_000 },
  removeOnComplete: { age: 86_400, count: 1_000 },
  removeOnFail: { age: 14 * 86_400 },
} as const;
export const EXTRACT_JOB_OPTIONS = {
  attempts: 4,
  backoff: { type: 'exponential', delay: 20_000 },
  removeOnComplete: { age: 86_400, count: 1_000 },
  removeOnFail: { age: 14 * 86_400 },
} as const;

export type AnalysisStage = 'crawl' | 'extract';

export interface AnalysisJobRef {
  workspaceId: string;
  analysisId: string;
  actorUserId: string | null;
  requestId: string;
}

/**
 * Enqueues Website Analyst jobs on the `website` queue. Always called after the transaction that
 * set the analysis status has committed (ADR-0005). Payloads carry ids only; the job id is
 * stable per analysis and stage, so a duplicate enqueue is a no-op. An enqueue failure is logged
 * and repaired by the `website-analysis-stuck` reconciler.
 */
@Injectable()
export class AnalysisJobs {
  constructor(
    private readonly queues: QueueRegistry,
    @InjectPinoLogger(AnalysisJobs.name) private readonly logger: PinoLogger,
  ) {}

  static jobIdFor(stage: AnalysisStage, analysisId: string, retry?: number): string {
    return retry ? jobId(stage, analysisId, 'r', retry) : jobId(stage, analysisId);
  }

  async enqueue(stage: AnalysisStage, ref: AnalysisJobRef, retry?: number): Promise<boolean> {
    const data = createJobEnvelope({
      workspaceId: ref.workspaceId,
      requestId: ref.requestId,
      actorUserId: ref.actorUserId,
      entity: { type: 'website_analysis', id: ref.analysisId },
    });
    try {
      await this.queues
        .get(QUEUE_NAMES.website)
        .add(stage === 'crawl' ? JOB_NAMES.websiteCrawl : JOB_NAMES.websiteExtract, data, {
          jobId: AnalysisJobs.jobIdFor(stage, ref.analysisId, retry),
          ...(stage === 'crawl' ? CRAWL_JOB_OPTIONS : EXTRACT_JOB_OPTIONS),
        });
      return true;
    } catch (error) {
      this.logger.error(
        { err: error, workspaceId: ref.workspaceId, analysisId: ref.analysisId, stage },
        'Website analysis enqueue failed; the reconciler will retry',
      );
      return false;
    }
  }

  /** State of the stage's job, for the reconciler. */
  async state(stage: AnalysisStage, analysisId: string): Promise<string | null> {
    const job = await this.queues
      .get(QUEUE_NAMES.website)
      .getJob(AnalysisJobs.jobIdFor(stage, analysisId));
    return job ? job.getState() : null;
  }
}
