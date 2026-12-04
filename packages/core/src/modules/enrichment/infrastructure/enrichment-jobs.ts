import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { JOB_NAMES, type JobName, QUEUE_NAMES } from '@lga/contracts';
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

export type EnrichmentKind = 'find-email' | 'company' | 'research';

export const ENRICHMENT_JOB: Readonly<Record<EnrichmentKind, JobName>> = {
  'find-email': JOB_NAMES.enrichContact,
  company: JOB_NAMES.enrichCompany,
  research: JOB_NAMES.researchCompany,
};

export interface EnrichmentJobRef {
  workspaceId: string;
  actorUserId: string | null;
  requestId: string;
}

/**
 * Enqueues `enrich.contact`, `enrich.company` or `research.company` for a workspace after commit
 * (ADR-0050). Jobs carry the workspace id only and work through the pending markers
 * (`email_search_requested_at`, `enrichment_requested_at`, `research_requested_at`).
 */
@Injectable()
export class EnrichmentJobs {
  constructor(
    private readonly queues: QueueRegistry,
    @InjectPinoLogger(EnrichmentJobs.name) private readonly logger: PinoLogger,
  ) {}

  async enqueue(kind: EnrichmentKind, ref: EnrichmentJobRef): Promise<boolean> {
    try {
      await this.queues.get(QUEUE_NAMES.enrichment).add(
        ENRICHMENT_JOB[kind],
        createJobEnvelope({
          workspaceId: ref.workspaceId,
          requestId: ref.requestId,
          actorUserId: ref.actorUserId,
          entity: { type: 'workspace', id: ref.workspaceId },
        }),
        { jobId: jobId('enrich', kind, ref.workspaceId, randomUUID()), ...OPTIONS },
      );
      return true;
    } catch (error) {
      this.logger.error(
        { err: error, workspaceId: ref.workspaceId, kind },
        'Enrichment enqueue failed; the reconciler will retry',
      );
      return false;
    }
  }
}
