import { Injectable } from '@nestjs/common';
import { type JobEnvelope } from '@lga/contracts';
import { ReplySuggester } from '@lga/core';
import { type Job, UnrecoverableError } from 'bullmq';

/**
 * `reply.suggest` on the `ai` queue (INB-05, ADR-0066): writes one suggested answer. Idempotent per
 * row (only a PENDING suggestion is written; the credit key is per version). When the last attempt
 * fails, the composer opens empty.
 */
@Injectable()
export class ReplySuggestProcessor {
  constructor(private readonly suggester: ReplySuggester) {}

  async handle(job: Job, envelope: JobEnvelope): Promise<unknown> {
    if (envelope.entity.type !== 'reply_suggestion' || !envelope.workspaceId)
      throw new UnrecoverableError('reply.suggest needs a workspace and a reply_suggestion');
    const ref = {
      workspaceId: envelope.workspaceId,
      suggestionId: envelope.entity.id,
      actorUserId: envelope.actorUserId,
      requestId: envelope.requestId,
    };
    const finalAttempt = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
    try {
      return { outcome: await this.suggester.run(ref, { finalAttempt }) };
    } catch (error) {
      if (finalAttempt) await this.suggester.giveUp(ref);
      throw error;
    }
  }
}
