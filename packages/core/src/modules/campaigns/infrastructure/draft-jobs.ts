import { Injectable } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { createJobEnvelope, jobId } from '../../../queue/jobs.js';
import { QueueRegistry } from '../../../queue/queue.module.js';

/** `ai` retry policy (06-background-jobs §4). */
const OPTIONS = {
  attempts: 4,
  backoff: { type: 'exponential', delay: 20_000 },
  removeOnComplete: { age: 86_400, count: 5_000 },
  removeOnFail: { age: 14 * 86_400 },
} as const;

export interface DraftJobRef {
  workspaceId: string;
  draftId: string;
  actorUserId: string | null;
  requestId: string;
}

/**
 * Enqueues `draft.generate` after commit (CAM-04, ADR-0058); ids only; one stable job id per
 * draft row (a regenerate is a new row, so a new job). Re-enqueues by the reconcilers add a
 * suffix so a completed job does not swallow them.
 */
@Injectable()
export class DraftJobs {
  constructor(
    private readonly queues: QueueRegistry,
    @InjectPinoLogger(DraftJobs.name) private readonly logger: PinoLogger,
  ) {}

  static jobIdFor(draftId: string, retry?: number): string {
    return retry ? jobId('draft', draftId, 'r', retry) : jobId('draft', draftId);
  }

  /** Enqueues every draft; returns how many were accepted by the queue. */
  async enqueueMany(refs: readonly DraftJobRef[], retry?: number): Promise<number> {
    if (refs.length === 0) return 0;
    try {
      await this.queues.get(QUEUE_NAMES.ai).addBulk(
        refs.map((ref) => ({
          name: JOB_NAMES.draftGenerate,
          data: createJobEnvelope({
            workspaceId: ref.workspaceId,
            requestId: ref.requestId,
            actorUserId: ref.actorUserId,
            entity: { type: 'message_draft', id: ref.draftId },
          }),
          opts: { jobId: DraftJobs.jobIdFor(ref.draftId, retry), ...OPTIONS },
        })),
      );
      return refs.length;
    } catch (error) {
      this.logger.error(
        { err: error, workspaceId: refs[0]!.workspaceId, drafts: refs.length },
        'Draft enqueue failed; the reconciler will retry',
      );
      return 0;
    }
  }
}
