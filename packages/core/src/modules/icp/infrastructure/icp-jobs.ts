import { Injectable } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { createJobEnvelope, jobId } from '../../../queue/jobs.js';
import { QueueRegistry } from '../../../queue/queue.module.js';

/** `ai` retry policy (06-background-jobs §4). */
const OPTIONS = {
  attempts: 4,
  backoff: { type: 'exponential', delay: 20_000 },
  removeOnComplete: { age: 86_400, count: 1_000 },
  removeOnFail: { age: 14 * 86_400 },
} as const;

export interface IcpJobRef {
  workspaceId: string;
  generationId: string;
  actorUserId: string | null;
  requestId: string;
}

/** Enqueues `icp.generate` after commit; ids only; one stable job id per generation. */
@Injectable()
export class IcpJobs {
  constructor(
    private readonly queues: QueueRegistry,
    @InjectPinoLogger(IcpJobs.name) private readonly logger: PinoLogger,
  ) {}

  static jobIdFor(generationId: string, retry?: number): string {
    return retry ? jobId('icp', generationId, 'r', retry) : jobId('icp', generationId);
  }

  async enqueue(ref: IcpJobRef, retry?: number): Promise<boolean> {
    try {
      await this.queues.get(QUEUE_NAMES.ai).add(
        JOB_NAMES.icpGenerate,
        createJobEnvelope({
          workspaceId: ref.workspaceId,
          requestId: ref.requestId,
          actorUserId: ref.actorUserId,
          entity: { type: 'icp_generation', id: ref.generationId },
        }),
        { jobId: IcpJobs.jobIdFor(ref.generationId, retry), ...OPTIONS },
      );
      return true;
    } catch (error) {
      this.logger.error(
        { err: error, workspaceId: ref.workspaceId, generationId: ref.generationId },
        'ICP generation enqueue failed; the reconciler will retry',
      );
      return false;
    }
  }

  async state(generationId: string): Promise<string | null> {
    const job = await this.queues.get(QUEUE_NAMES.ai).getJob(IcpJobs.jobIdFor(generationId));
    return job ? job.getState() : null;
  }
}
