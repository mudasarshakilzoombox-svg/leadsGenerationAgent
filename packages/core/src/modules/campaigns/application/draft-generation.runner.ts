import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { type ActionGate, AiActionPipeline } from '../../../platform/ai/pipeline.js';
import {
  hasBlocking,
  type LintIssue,
  lintDraft,
} from '../../../platform/ai/prompts/draft-generate/lint.js';
import {
  type GeneratedDraft,
  lintContextFor,
  lintGenerated,
  normaliseGenerated,
} from '../../../platform/ai/prompts/draft-generate/v1.js';
import { createTenantClient, type TenantClient } from '../../../tenancy/tenant-client.js';
import { parseWorkspaceSettings } from '../../../tenancy/workspace-settings.js';
import { CreditsService } from '../../billing/index.js';
import {
  evaluateCountryPolicy,
  normalizeDomain,
  SuppressionChecker,
  workspaceCountryPolicy,
} from '../../compliance/index.js';
import { NotificationDispatcher } from '../../notifications/index.js';
import { isLiveEnrollment, renderTemplate } from '../domain/index.js';
import type { DraftJobRef } from '../infrastructure/draft-jobs.js';
import { type DraftContext, loadDraftContext } from './draft-context.js';

export type DraftGenerationOutcome = 'stored' | 'blocked' | 'failed' | 'skipped' | 'NO_CREDITS';

type DraftEffect = { type: 'draft.store'; blocked: boolean };

/** AIC-ACT-DRAFT (15 §5): the Copywriter may only store a draft for review, never approve. */
export const draftActionGate: ActionGate<GeneratedDraft, DraftEffect> = {
  allowed: ['draft.store'],
  decide: (_out, ctx) => [{ type: 'draft.store', blocked: ctx.keptBlocks.length > 0 }],
};

/** A transient AI failure: the job retries (the credit was released). */
export class RetryableDraftError extends Error {
  constructor(readonly code: string) {
    super(`Draft generation failed transiently: ${code}`);
  }
}

/** Deterministic per draft version: replays never charge twice (10-billing §5.1). */
export function draftCreditKey(recipientId: string, stepId: string, version: number): string {
  return `draft_${recipientId}_${stepId}_${version}`;
}

export function draftContentHash(subject: string, body: string): string {
  return createHash('sha256').update(`${subject}\n\n${body}`).digest('hex');
}

/**
 * Writes one draft (CAM-04, CAM-05, APR-02; ADR-0058) in the worker:
 * PRE-13 suppression and country re-check (no charge) → L0 template render (0 credits) or
 * reserve 1 credit → Copywriter through AiActionPipeline → lint → store for review →
 * settle (clean) or release (blocking issues kept, owner decision 2026-12-07; or failure).
 * Out of credits pauses generation for the campaign and emails the Owner once (CAM-04 AC4).
 */
@Injectable()
export class DraftGenerationRunner {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pipeline: AiActionPipeline,
    private readonly credits: CreditsService,
    private readonly suppression: SuppressionChecker,
    private readonly notifications: NotificationDispatcher,
    @InjectPinoLogger(DraftGenerationRunner.name) private readonly logger: PinoLogger,
  ) {}

  async run(
    ref: DraftJobRef,
    options: { finalAttempt: boolean } = { finalAttempt: true },
  ): Promise<DraftGenerationOutcome> {
    const { workspaceId, draftId } = ref;
    const db = createTenantClient(this.prisma, workspaceId);
    const draft = await db.messageDraft.findFirst({
      where: { id: draftId, workspaceId },
      select: {
        id: true,
        status: true,
        origin: true,
        version: true,
        recipientId: true,
        stepId: true,
        instructions: true,
      },
    });
    if (!draft || draft.status !== 'PENDING_GENERATION') return 'skipped';

    const ctx = await loadDraftContext(db, this.prisma, workspaceId, {
      recipientId: draft.recipientId,
      stepId: draft.stepId,
      userInstruction: draft.instructions,
    });
    if (!ctx || ctx.campaign.deletedAt || !isLiveEnrollment(ctx.recipient.status as never)) {
      await this.finish(db, workspaceId, draftId, { status: 'SUPERSEDED' });
      return 'skipped';
    }
    if (['COMPLETED', 'ARCHIVED'].includes(ctx.campaign.status)) {
      await this.finish(db, workspaceId, draftId, { status: 'SUPERSEDED' });
      return 'skipped';
    }

    // AIC-PRE-13: never write (or charge for) a draft to someone we may not email.
    const blocked = await this.recipientBlock(workspaceId, ctx);
    if (blocked) {
      await this.finish(db, workspaceId, draftId, {
        status: 'GENERATION_FAILED',
        failureCode: blocked,
      });
      return 'failed';
    }
    if (ctx.recipient.assignSender && ctx.recipient.senderMailboxId) {
      // Sticky sender (CAM-07): the signature in the draft matches the mailbox that sends it.
      await db.campaignRecipient.updateMany({
        where: { id: ctx.recipient.id, workspaceId, inboxConnectionId: null },
        data: { inboxConnectionId: ctx.recipient.senderMailboxId },
      });
    }

    if (draft.origin === 'TEMPLATE') return this.renderTemplateDraft(db, workspaceId, draftId, ctx);

    const reservation = await this.credits.reserve({
      workspaceId,
      action: 'AI_DRAFT',
      idempotencyKey: draftCreditKey(draft.recipientId, draft.stepId, draft.version),
      actorUserId: ref.actorUserId,
      reference: { type: 'message_draft', id: draftId },
    });
    if (!reservation.ok) {
      await this.pauseForCredits(db, workspaceId, ctx.campaign.id, ref);
      return 'NO_CREDITS';
    }
    const release = () => this.credits.release(workspaceId, reservation.reservationId, 'FAILED');
    await db.messageDraft.updateMany({
      where: { id: draftId, workspaceId, status: 'PENDING_GENERATION' },
      data: { creditReservationId: reservation.reservationId },
    });

    const result = await this.pipeline.run({
      task: 'draft.generate',
      context: ctx.vars,
      scope: {
        workspaceId,
        actorUserId: ref.actorUserId,
        entity: { type: 'message_draft', id: draftId },
      },
      gate: draftActionGate,
      idempotencyKey: `draft_${draftId}`,
    });
    if (!result.ok || !result.output) {
      await release();
      const transient =
        result.status === 'PROVIDER_ERROR' ||
        result.status === 'TIMEOUT' ||
        (result.status === 'BUDGET_BLOCKED' && result.errorCode === 'RATE_LIMITED');
      if (transient && !options.finalAttempt) {
        throw new RetryableDraftError(result.errorCode ?? result.status);
      }
      const failureCode =
        result.status === 'MODEL_REFUSED'
          ? 'MODEL_REFUSED'
          : result.status === 'CHECK_BLOCKED' && result.errorCode !== 'OUTPUT_REJECTED'
            ? 'INPUT_REJECTED'
            : transient || result.status === 'BUDGET_BLOCKED'
              ? 'AI_UNAVAILABLE'
              : 'GENERATION_FAILED';
      await this.finish(db, workspaceId, draftId, {
        status: 'GENERATION_FAILED',
        failureCode,
        aiRunId: result.aiRunId,
      });
      return 'failed';
    }

    const out = result.output;
    const text = normaliseGenerated(out);
    const issues = lintGenerated(ctx.vars, out);
    const blocking = hasBlocking(issues);
    const factIds = out.factIds.flatMap((alias) => {
      const id = ctx.factIdByAlias.get(alias);
      return id ? [id] : [];
    });
    const stored = await this.finish(db, workspaceId, draftId, {
      status: 'NEEDS_REVIEW',
      subject: text.subject,
      bodyText: text.body,
      lintWarnings: issues as unknown as Prisma.InputJsonValue,
      hasBlockingIssues: blocking,
      factIds,
      aiRunId: result.aiRunId,
      // Kept on the draft so "Approve all that pass" leaves it for a person (ADR-0064).
      injectionSuspected: result.injectionSuspected,
      contentHash: draftContentHash(text.subject, text.body),
      failureCode: null,
    });
    // Charged only for a draft that can be approved as written (owner decision 2026-12-07).
    if (stored && !blocking) await this.credits.settle(workspaceId, reservation.reservationId);
    else await release();
    return stored ? (blocking ? 'blocked' : 'stored') : 'skipped';
  }

  /** The job gave up (retries exhausted): the draft shows "Couldn't generate, retry". */
  async giveUp(ref: DraftJobRef): Promise<void> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const draft = await db.messageDraft.findFirst({
      where: { id: ref.draftId, workspaceId: ref.workspaceId, status: 'PENDING_GENERATION' },
      select: { creditReservationId: true },
    });
    if (!draft) return;
    if (draft.creditReservationId) {
      await this.credits.release(ref.workspaceId, draft.creditReservationId, 'FAILED');
    }
    await this.finish(db, ref.workspaceId, ref.draftId, {
      status: 'GENERATION_FAILED',
      failureCode: 'AI_UNAVAILABLE',
    });
  }

  // ---------------------------------------------------------------- helpers

  /** L0 (APR-02): the step template with merge fields, linted, 0 credits, no AI run. */
  private async renderTemplateDraft(
    db: TenantClient,
    workspaceId: string,
    draftId: string,
    ctx: DraftContext,
  ): Promise<DraftGenerationOutcome> {
    if (!ctx.step.subjectTemplate?.trim() || !ctx.step.bodyTemplate?.trim()) {
      await this.finish(db, workspaceId, draftId, {
        status: 'GENERATION_FAILED',
        failureCode: 'TEMPLATE_MISSING',
      });
      return 'failed';
    }
    const subject = renderTemplate(ctx.step.subjectTemplate, ctx.mergeValues)
      .replace(/\s+/g, ' ')
      .trim();
    const body = renderTemplate(ctx.step.bodyTemplate, ctx.mergeValues).trim();
    const issues: LintIssue[] = lintDraft(
      { subject, body },
      lintContextFor(ctx.vars, { factIds: [] }),
    );
    const blocking = hasBlocking(issues);
    const stored = await this.finish(db, workspaceId, draftId, {
      status: 'NEEDS_REVIEW',
      subject,
      bodyText: body,
      lintWarnings: issues as unknown as Prisma.InputJsonValue,
      hasBlockingIssues: blocking,
      factIds: [],
      contentHash: draftContentHash(subject, body),
      failureCode: null,
    });
    return stored ? (blocking ? 'blocked' : 'stored') : 'skipped';
  }

  /** Writes the outcome only while the draft is still pending (it may have been superseded). */
  private async finish(
    db: TenantClient,
    workspaceId: string,
    draftId: string,
    data: Prisma.MessageDraftUpdateManyMutationInput,
  ): Promise<boolean> {
    const { count } = await db.messageDraft.updateMany({
      where: { id: draftId, workspaceId, status: 'PENDING_GENERATION' },
      data: { ...data, rowVersion: { increment: 1 } },
    });
    return count === 1;
  }

  private async recipientBlock(workspaceId: string, ctx: DraftContext): Promise<string | null> {
    const c = ctx.contact;
    if (c.deleted || c.status !== 'ACTIVE' || !c.email) return 'LEAD_UNAVAILABLE';
    if (c.companyStatus && c.companyStatus !== 'ACTIVE') return 'LEAD_UNAVAILABLE';
    const hit = await this.suppression.check(workspaceId, {
      emails: [c.email],
      domains: c.companyDomain ? [c.companyDomain] : [],
    });
    if (
      hit.emails.has(c.email) ||
      (c.companyDomain !== null && hit.domains.has(normalizeDomain(c.companyDomain))) ||
      hit.domains.has(normalizeDomain(c.email))
    ) {
      return 'SUPPRESSED';
    }
    const ws = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { settings: true },
    });
    const policy = workspaceCountryPolicy(parseWorkspaceSettings(ws?.settings));
    const country = evaluateCountryPolicy(
      { country: c.country, lawfulBasis: c.lawfulBasis },
      policy,
    );
    return country.status === 'ALLOWED' ? null : 'COUNTRY_BLOCKED';
  }

  /**
   * CAM-04 AC4: generation pauses for the campaign (a separate flag, since a Draft campaign has
   * no PAUSED edge); an Active campaign also pauses with OUT_OF_CREDITS. The Owner is emailed
   * once per pause; `draft-generation-resume` clears it when credits are back.
   */
  private async pauseForCredits(
    db: TenantClient,
    workspaceId: string,
    campaignId: string,
    ref: DraftJobRef,
  ): Promise<void> {
    const now = new Date();
    const { count } = await db.campaign.updateMany({
      where: { id: campaignId, workspaceId, generationPausedReason: null },
      data: { generationPausedReason: 'OUT_OF_CREDITS', generationPausedAt: now },
    });
    await db.campaign.updateMany({
      where: { id: campaignId, workspaceId, status: 'ACTIVE' },
      data: { status: 'PAUSED', pausedReason: 'OUT_OF_CREDITS', rowVersion: { increment: 1 } },
    });
    if (count === 0) return;
    this.logger.info({ workspaceId, campaignId }, 'Draft generation paused: out of credits');
    const owner = await this.prisma.workspaceMember.findFirst({
      where: { workspaceId, roleKey: 'OWNER' },
      select: { userId: true },
    });
    if (owner) {
      await this.notifications.email(
        'campaign.drafts_out_of_credits',
        { type: 'user', id: owner.userId },
        { workspaceId, requestId: ref.requestId, campaignId },
      );
    }
  }
}
