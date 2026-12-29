import { Injectable } from '@nestjs/common';
import type { SuggestionFailureCode } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { type ActionGate, AiActionPipeline } from '../../../platform/ai/pipeline.js';
import {
  normaliseSuggestion,
  type SuggestedReply,
} from '../../../platform/ai/prompts/reply-suggest/v1.js';
import { createTenantClient, type TenantClient } from '../../../tenancy/tenant-client.js';
import { CreditsService } from '../../billing/index.js';
import { normalizeDomain, SuppressionChecker } from '../../compliance/index.js';
import type { SuggestJobRef } from '../infrastructure/reply-jobs.js';
import { loadSuggestionContext } from './suggestion-context.js';

type SuggestionEffect = { type: 'suggestion.store' };

/** AIC-ACT-SUGGEST (15 §6): the text is stored for a person. It is never sent by the model. */
export const suggestionActionGate: ActionGate<SuggestedReply, SuggestionEffect> = {
  allowed: ['suggestion.store'],
  decide: () => [{ type: 'suggestion.store' }],
};

/** The AI provider failed for now: the job retries once (the credit was released). */
export class RetryableSuggestError extends Error {
  constructor(readonly code: string) {
    super(`Reply suggestion failed transiently: ${code}`);
    this.name = 'RetryableSuggestError';
  }
}

/** One charge per version, however often the job runs (10-billing §5.1). */
export const suggestionCreditKey = (messageId: string, version: number) =>
  `reply_suggest_${messageId}_${version}`;

export type SuggestOutcome = 'ready' | 'failed' | 'skipped';

/**
 * `reply.suggest` (INB-05, ADR-0066): writes one suggested answer in the worker. Reserve 1 credit
 * → AiActionPipeline (one repair) → store → settle; the credit is released whenever there is no
 * usable text, so nobody pays for an empty composer.
 */
@Injectable()
export class ReplySuggester {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pipeline: AiActionPipeline,
    private readonly credits: CreditsService,
    private readonly suppression: SuppressionChecker,
    @InjectPinoLogger(ReplySuggester.name) private readonly logger: PinoLogger,
  ) {}

  async run(
    ref: SuggestJobRef,
    options: { finalAttempt: boolean } = { finalAttempt: true },
  ): Promise<SuggestOutcome> {
    const { workspaceId, suggestionId } = ref;
    const db = createTenantClient(this.prisma, workspaceId);
    const row = await db.replySuggestion.findFirst({
      where: { id: suggestionId, workspaceId, status: 'PENDING' },
      select: { messageId: true, version: true, instructions: true, requestedByUserId: true },
    });
    if (!row) return 'skipped';
    const ctx = await loadSuggestionContext(db, this.prisma, workspaceId, {
      messageId: row.messageId,
      requestedByUserId: row.requestedByUserId,
      instruction: row.instructions,
    });
    // AIC-PRE-13: nothing is written (or charged) for someone we may not email.
    if (!ctx || (await this.suppressed(workspaceId, ctx.emails)))
      return this.fail(db, workspaceId, suggestionId, 'NOT_USABLE');

    const reservation = await this.credits.reserve({
      workspaceId,
      action: 'AI_REPLY',
      idempotencyKey: suggestionCreditKey(row.messageId, row.version),
      actorUserId: row.requestedByUserId,
      reference: { type: 'reply_suggestion', id: suggestionId },
    });
    if (!reservation.ok) return this.fail(db, workspaceId, suggestionId, 'NO_CREDITS');
    const { reservationId } = reservation;
    await db.replySuggestion.updateMany({
      where: { id: suggestionId, workspaceId, status: 'PENDING' },
      data: { creditReservationId: reservationId },
    });

    const result = await this.pipeline.run<SuggestedReply, SuggestionEffect>({
      task: 'reply.suggest',
      context: ctx.vars,
      scope: {
        workspaceId,
        actorUserId: row.requestedByUserId,
        entity: { type: 'reply_suggestion', id: suggestionId },
      },
      gate: suggestionActionGate,
      idempotencyKey: `suggest_${suggestionId}`,
    });
    if (!result.ok || !result.output) {
      await this.credits.release(workspaceId, reservationId, 'FAILED');
      const transient =
        result.status === 'PROVIDER_ERROR' ||
        result.status === 'TIMEOUT' ||
        (result.status === 'BUDGET_BLOCKED' && result.errorCode === 'RATE_LIMITED');
      if (transient && !options.finalAttempt)
        throw new RetryableSuggestError(result.errorCode ?? result.status);
      return this.fail(
        db,
        workspaceId,
        suggestionId,
        transient || result.status === 'BUDGET_BLOCKED' ? 'AI_UNAVAILABLE' : 'NOT_USABLE',
        result.aiRunId,
      );
    }
    const stored = await this.finish(db, workspaceId, suggestionId, {
      status: 'READY',
      bodyText: normaliseSuggestion(result.output),
      aiRunId: result.aiRunId,
      failureCode: null,
    });
    // Erased or given up in the meantime: no text, no charge.
    if (stored) await this.credits.settle(workspaceId, reservationId);
    else await this.credits.release(workspaceId, reservationId, 'FAILED');
    return stored ? 'ready' : 'skipped';
  }

  /** The job ended without an answer (retries used up, or lost for too long). */
  async giveUp(ref: Pick<SuggestJobRef, 'workspaceId' | 'suggestionId'>): Promise<void> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const row = await db.replySuggestion.findFirst({
      where: { id: ref.suggestionId, workspaceId: ref.workspaceId, status: 'PENDING' },
      select: { creditReservationId: true },
    });
    if (!row) return;
    if (row.creditReservationId)
      await this.credits.release(ref.workspaceId, row.creditReservationId, 'FAILED');
    await this.fail(db, ref.workspaceId, ref.suggestionId, 'AI_UNAVAILABLE');
  }

  private async suppressed(workspaceId: string, emails: string[]): Promise<boolean> {
    const hit = await this.suppression.check(workspaceId, {
      emails,
      domains: emails.map(normalizeDomain),
    });
    return hit.emails.size > 0 || hit.domains.size > 0;
  }

  private async fail(
    db: TenantClient,
    workspaceId: string,
    suggestionId: string,
    code: SuggestionFailureCode,
    aiRunId: string | null = null,
  ): Promise<SuggestOutcome> {
    await this.finish(db, workspaceId, suggestionId, {
      status: 'FAILED',
      failureCode: code,
      ...(aiRunId ? { aiRunId } : {}),
    });
    this.logger.info({ workspaceId, suggestionId, code }, 'reply.suggestion_failed');
    return 'failed';
  }

  private async finish(
    db: TenantClient,
    workspaceId: string,
    suggestionId: string,
    data: Prisma.ReplySuggestionUpdateManyMutationInput,
  ): Promise<boolean> {
    const { count } = await db.replySuggestion.updateMany({
      where: { id: suggestionId, workspaceId, status: 'PENDING' },
      data,
    });
    return count === 1;
  }
}
