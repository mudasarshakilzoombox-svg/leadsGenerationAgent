import { Injectable } from '@nestjs/common';
import { type JobEnvelope } from '@lga/contracts';
import { DraftGenerationRunner } from '@lga/core';
import { type Job, UnrecoverableError } from 'bullmq';

/**
 * `draft.generate` on the `ai` queue (CAM-04, ADR-0058): one Copywriter run or L0 template
 * render. Idempotent per draft row (only a PENDING_GENERATION draft is written; the credit key is
 * per draft version). When the last attempt fails, the draft becomes "Couldn't generate".
 */
@Injectable()
export class DraftProcessor {
  constructor(private readonly runner: DraftGenerationRunner) {}

  async handle(job: Job, envelope: JobEnvelope): Promise<unknown> {
    if (envelope.entity.type !== 'message_draft' || !envelope.workspaceId)
      throw new UnrecoverableError('draft.generate needs a workspace and a message_draft entity');
    const ref = {
      workspaceId: envelope.workspaceId,
      draftId: envelope.entity.id,
      actorUserId: envelope.actorUserId,
      requestId: envelope.requestId,
    };
    const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    try {
      return { outcome: await this.runner.run(ref, { finalAttempt }) };
    } catch (error) {
      if (finalAttempt) await this.runner.giveUp(ref);
      throw error;
    }
  }
}
