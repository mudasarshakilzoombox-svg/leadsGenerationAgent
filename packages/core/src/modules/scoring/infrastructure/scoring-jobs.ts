import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { createJobEnvelope, jobId } from '../../../queue/jobs.js';
import { QueueRegistry } from '../../../queue/queue.module.js';

/** `standard` retry policy (06 §5): 5 attempts, exponential from 30 s. */
const OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 30_000 },
  removeOnComplete: { age: 86_400, count: 1_000 },
  removeOnFail: { age: 14 * 86_400 },
} as const;

export interface ScoringJobRef {
  workspaceId: string;
  actorUserId: string | null;
  requestId: string;
}

/**
 * Enqueues `score.lead` for a workspace after commit (ADR-0052). The job carries the workspace id
 * only and scores the leads that are pending (marker set, never scored, or their contact or
 * company changed since). The fairness lease runs one job per workspace at a time; a late job
 * finds nothing left to do.
 */
@Injectable()
export class ScoringJobs {
  constructor(
    private readonly queues: QueueRegistry,
    @InjectPinoLogger(ScoringJobs.name) private readonly logger: PinoLogger,
  ) {}

  async enqueue(ref: ScoringJobRef): Promise<boolean> {
    try {
      await this.queues.get(QUEUE_NAMES.scoring).add(
        JOB_NAMES.scoreLead,
        createJobEnvelope({
          workspaceId: ref.workspaceId,
          requestId: ref.requestId,
          actorUserId: ref.actorUserId,
          entity: { type: 'workspace', id: ref.workspaceId },
        }),
        { jobId: jobId('score', ref.workspaceId, randomUUID()), ...OPTIONS },
      );
      return true;
    } catch (error) {
      this.logger.error(
        { err: error, workspaceId: ref.workspaceId },
        'Scoring enqueue failed; the reconciler will retry',
      );
      return false;
    }
  }
}
