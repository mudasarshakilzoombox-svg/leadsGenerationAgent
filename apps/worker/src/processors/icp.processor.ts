import { Injectable } from '@nestjs/common';
import { type JobEnvelope } from '@lga/contracts';
import { IcpGenerationRunner } from '@lga/core';
import { type Job, UnrecoverableError } from 'bullmq';

/**
 * `icp.generate` on the `ai` queue (06-background-jobs §2): one ICP Strategist run. Idempotent
 * per generation. When the last attempt fails unexpectedly, the generation is marked FAILED
 * (credits released) before the job fails.
 */
@Injectable()
export class IcpProcessor {
  constructor(private readonly runner: IcpGenerationRunner) {}

  async handle(job: Job, envelope: JobEnvelope): Promise<unknown> {
    if (envelope.entity.type !== 'icp_generation' || !envelope.workspaceId)
      throw new UnrecoverableError('icp.generate needs a workspace and an icp_generation entity');
    const ref = {
      workspaceId: envelope.workspaceId,
      generationId: envelope.entity.id,
      actorUserId: envelope.actorUserId,
      requestId: envelope.requestId,
    };
    const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    try {
      return { outcome: await this.runner.run(ref, { finalAttempt }) };
    } catch (error) {
      if (finalAttempt) await this.runner.fail(ref, 'AI_UNAVAILABLE', 'generate');
      throw error;
    }
  }
}
