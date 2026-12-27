import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { createJobEnvelope, jobId } from '../../../queue/jobs.js';
import { QueueRegistry } from '../../../queue/queue.module.js';

/** Provider retry policy (06 §5): 6 attempts, exponential from 60 s (Retry-After honoured). */
const OPTIONS = {
  attempts: 6,
  backoff: { type: 'exponential', delay: 60_000 },
  removeOnComplete: { age: 86_400, count: 1_000 },
  removeOnFail: { age: 14 * 86_400 },
} as const;

export interface VerificationJobRef {
  workspaceId: string;
  actorUserId: string | null;
  requestId: string;
}

/**
 * Enqueues `verify.batch` for a workspace after commit (ADR-0050). The job carries the workspace
 * id only: it works through the contacts whose `verification_requested_at` marker is set, so the
 * payload never holds addresses. Every request gets its own job id; the fairness lease runs one
 * at a time per workspace and a late job finds nothing left to do.
 */
@Injectable()
export class VerificationJobs {
  constructor(
    private readonly queues: QueueRegistry,
    @InjectPinoLogger(VerificationJobs.name) private readonly logger: PinoLogger,
  ) {}

  async enqueue(ref: VerificationJobRef): Promise<boolean> {
    try {
      await this.queues.get(QUEUE_NAMES.verification).add(
        JOB_NAMES.verifyBatch,
        createJobEnvelope({
          workspaceId: ref.workspaceId,
          requestId: ref.requestId,
          actorUserId: ref.actorUserId,
          entity: { type: 'workspace', id: ref.workspaceId },
        }),
        { jobId: jobId('verify', ref.workspaceId, randomUUID()), ...OPTIONS },
      );
      return true;
    } catch (error) {
      this.logger.error(
        { err: error, workspaceId: ref.workspaceId },
        'Verification enqueue failed; the reconciler will retry',
      );
      return false;
    }
  }
}
