import { Injectable } from '@nestjs/common';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { createJobEnvelope, jobId } from '../../../queue/jobs.js';
import { QueueRegistry } from '../../../queue/queue.module.js';

/** Short and idempotent: a few quick retries, then the `campaign-lead-runs` reconciler. */
const OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 15_000 },
  removeOnComplete: { age: 86_400, count: 2_000 },
  removeOnFail: { age: 14 * 86_400 },
} as const;

/** What asked for the advance; part of the job id so one trigger never swallows another. */
export type LeadRunTrigger = 'start' | 'discovery' | 'poll' | 'sweep';

export interface LeadRunJobRef {
  workspaceId: string;
  leadRunId: string;
  actorUserId: string | null;
  requestId: string;
  trigger: LeadRunTrigger;
}

/**
 * Enqueues `campaign.lead-run` (CAM-13, CAM-14, ADR-0064) on the `discovery` queue after commit;
 * ids only. The job id carries the trigger and a bucket (the minute, or the delay's due minute):
 * a completed job never swallows a later advance or one from another trigger (a search that
 * finishes in the minute it started), while repeats of one trigger within a minute collapse.
 */
@Injectable()
export class LeadRunJobs {
  constructor(
    private readonly queues: QueueRegistry,
    @InjectPinoLogger(LeadRunJobs.name) private readonly logger: PinoLogger,
  ) {}

  static jobIdFor(leadRunId: string, trigger: LeadRunTrigger, dueAtMs: number): string {
    return jobId('leadrun', leadRunId, trigger, Math.floor(dueAtMs / 60_000));
  }

  /** Enqueues an advance now, or after `delayMs`. Returns whether the queue accepted it. */
  async enqueue(ref: LeadRunJobRef, delayMs = 0): Promise<boolean> {
    const dueAt = Date.now() + delayMs;
    try {
      await this.queues.get(QUEUE_NAMES.discovery).add(
        JOB_NAMES.campaignLeadRun,
        createJobEnvelope({
          workspaceId: ref.workspaceId,
          requestId: ref.requestId,
          actorUserId: ref.actorUserId,
          entity: { type: 'campaign_lead_run', id: ref.leadRunId },
        }),
        {
          jobId: LeadRunJobs.jobIdFor(ref.leadRunId, ref.trigger, dueAt),
          ...(delayMs > 0 ? { delay: delayMs } : {}),
          ...OPTIONS,
        },
      );
      return true;
    } catch (error) {
      this.logger.error(
        { err: error, workspaceId: ref.workspaceId, leadRunId: ref.leadRunId },
        'Lead run enqueue failed; the reconciler will retry',
      );
      return false;
    }
  }
}
