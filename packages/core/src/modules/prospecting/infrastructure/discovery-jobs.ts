import { Injectable } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { createJobEnvelope, jobId } from '../../../queue/jobs.js';
import { QueueRegistry } from '../../../queue/queue.module.js';

/** `provider` retry policy (06-background-jobs §4): 6 attempts, exponential from 60 s. */
const OPTIONS = {
  attempts: 6,
  backoff: { type: 'exponential', delay: 60_000 },
  removeOnComplete: { age: 86_400, count: 1_000 },
  removeOnFail: { age: 14 * 86_400 },
} as const;

export interface DiscoveryJobRef {
  workspaceId: string;
  runId: string;
  actorUserId: string | null;
  requestId: string;
}

/** Enqueues `discovery.run` after commit; ids only; job id `disc_{runId}` (06 §3). */
@Injectable()
export class DiscoveryJobs {
  constructor(
    private readonly queues: QueueRegistry,
    @InjectPinoLogger(DiscoveryJobs.name) private readonly logger: PinoLogger,
  ) {}

  static jobIdFor(runId: string, retry?: number): string {
    return retry ? jobId('disc', runId, 'r', retry) : jobId('disc', runId);
  }

  async enqueue(ref: DiscoveryJobRef, retry?: number): Promise<boolean> {
    try {
      await this.queues.get(QUEUE_NAMES.discovery).add(
        JOB_NAMES.discoveryRun,
        createJobEnvelope({
          workspaceId: ref.workspaceId,
          requestId: ref.requestId,
          actorUserId: ref.actorUserId,
          entity: { type: 'discovery_run', id: ref.runId },
        }),
        { jobId: DiscoveryJobs.jobIdFor(ref.runId, retry), ...OPTIONS },
      );
      return true;
    } catch (error) {
      this.logger.error(
        { err: error, workspaceId: ref.workspaceId, runId: ref.runId },
        'Discovery enqueue failed; the reconciler will retry',
      );
      return false;
    }
  }

  async state(runId: string, retry?: number): Promise<string | null> {
    const job = await this.queues
      .get(QUEUE_NAMES.discovery)
      .getJob(DiscoveryJobs.jobIdFor(runId, retry));
    return job ? job.getState() : null;
  }
}
