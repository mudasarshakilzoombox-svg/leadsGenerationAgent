import { Injectable } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { createJobEnvelope, jobId } from '../../../queue/jobs.js';
import { QueueRegistry } from '../../../queue/queue.module.js';

/** Imports call no provider: a few quick retries, then the stuck reconciler takes over. */
const OPTIONS = {
  attempts: 4,
  backoff: { type: 'exponential', delay: 15_000 },
  removeOnComplete: { age: 86_400, count: 1_000 },
  removeOnFail: { age: 14 * 86_400 },
} as const;

export interface ImportJobRef {
  workspaceId: string;
  importId: string;
  actorUserId: string | null;
  requestId: string;
}

/**
 * Enqueues `import.process` after commit, on the `discovery` queue (06 §2: one discovery or import
 * per workspace at a time); ids only; job id `import_{importId}` (06 §3).
 */
@Injectable()
export class ImportJobs {
  constructor(
    private readonly queues: QueueRegistry,
    @InjectPinoLogger(ImportJobs.name) private readonly logger: PinoLogger,
  ) {}

  static jobIdFor(importId: string, retry?: number): string {
    return retry ? jobId('import', importId, 'r', retry) : jobId('import', importId);
  }

  async enqueue(ref: ImportJobRef, retry?: number): Promise<boolean> {
    try {
      await this.queues.get(QUEUE_NAMES.discovery).add(
        JOB_NAMES.importProcess,
        createJobEnvelope({
          workspaceId: ref.workspaceId,
          requestId: ref.requestId,
          actorUserId: ref.actorUserId,
          entity: { type: 'import_batch', id: ref.importId },
        }),
        { jobId: ImportJobs.jobIdFor(ref.importId, retry), ...OPTIONS },
      );
      return true;
    } catch (error) {
      this.logger.error(
        { err: error, workspaceId: ref.workspaceId, importId: ref.importId },
        'Import enqueue failed; the reconciler will retry',
      );
      return false;
    }
  }

  async state(importId: string, retry?: number): Promise<string | null> {
    const job = await this.queues
      .get(QUEUE_NAMES.discovery)
      .getJob(ImportJobs.jobIdFor(importId, retry));
    return job ? job.getState() : null;
  }
}
