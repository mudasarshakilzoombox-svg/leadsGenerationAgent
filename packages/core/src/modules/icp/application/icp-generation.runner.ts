import { Injectable } from '@nestjs/common';
import { IcpHintsSchema } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { AgentRunRecorder } from '../../../platform/ai/agent-runs.js';
import { type ActionGate, AiActionPipeline } from '../../../platform/ai/pipeline.js';
import {
  type IcpGenerateVars,
  type IcpProposals,
  type NormalisedIcp,
  normaliseProposal,
} from '../../../platform/ai/prompts/icp-generate/v1.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import { CreditsService } from '../../billing/index.js';
import type { IcpJobRef } from '../infrastructure/icp-jobs.js';

export class RetryableIcpError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'RetryableIcpError';
  }
}

/** AIC-ACT-ICP (15 §6): the only effect is creating DRAFT ICPs. Never activates or spends. */
type IcpEffect = { type: 'icp.create_drafts'; icps: NormalisedIcp[] };

export function icpActionGate(vars: IcpGenerateVars): ActionGate<IcpProposals, IcpEffect> {
  const offeringIds = new Set(vars.offerings.map((o) => o.id));
  return {
    allowed: ['icp.create_drafts'],
    decide: (output) => [
      {
        type: 'icp.create_drafts',
        icps: output.icps.map((p) => normaliseProposal(p, offeringIds)),
      },
    ],
  };
}

const ERRORS = {
  AI_UNAVAILABLE: 'The ICP service is unavailable right now. Try again shortly.',
  GENERATION_FAILED: 'We could not propose ICPs for this business. Try again, or add hints.',
  PROFILE_UNAVAILABLE: 'The business profile is no longer available.',
  TIMEOUT: 'Generating ICPs took too long. Try again.',
} as const;
export type IcpGenerationErrorCode = keyof typeof ERRORS;

/**
 * Worker side of the ICP Strategist (05-ai-orchestration §3): assemble → `icp.generate` →
 * normalise (AIC-OUT-16) → persist DRAFT ICPs with personas. Idempotent per generation: it acts
 * only from QUEUED/RUNNING, so a redelivered job is a no-op.
 */
@Injectable()
export class IcpGenerationRunner {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pipeline: AiActionPipeline,
    private readonly agentRuns: AgentRunRecorder,
    private readonly credits: CreditsService,
    @InjectPinoLogger(IcpGenerationRunner.name) private readonly logger: PinoLogger,
  ) {}

  async run(
    ref: IcpJobRef,
    options: { finalAttempt: boolean },
  ): Promise<'completed' | 'failed' | 'skipped'> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const generation = await db.icpGeneration.findFirst({
      where: { id: ref.generationId, workspaceId: ref.workspaceId },
      select: {
        status: true,
        hints: true,
        agentRunId: true,
        creditReservationId: true,
        businessProfileId: true,
        startedAt: true,
      },
    });
    if (!generation || (generation.status !== 'QUEUED' && generation.status !== 'RUNNING'))
      return 'skipped';
    await db.icpGeneration.updateMany({
      where: { id: ref.generationId, status: { in: ['QUEUED', 'RUNNING'] } },
      data: { status: 'RUNNING', startedAt: generation.startedAt ?? new Date() },
    });

    const profile = await db.businessProfile.findFirst({
      where: { id: generation.businessProfileId, workspaceId: ref.workspaceId, deletedAt: null },
      select: {
        name: true,
        summary: true,
        valueProposition: true,
        industriesServed: true,
        targetMarkets: true,
        differentiators: true,
        offerings: {
          where: { archivedAt: null },
          orderBy: { sortOrder: 'asc' },
          take: 30,
          select: { id: true, name: true, type: true, description: true },
        },
      },
    });
    if (!profile) {
      await this.fail(ref, 'PROFILE_UNAVAILABLE', 'assemble');
      return 'failed';
    }
    const run = generation.agentRunId;
    if (run) {
      await this.agentRuns.step(ref.workspaceId, run, 'assemble', 'SUCCEEDED');
      await this.agentRuns.step(ref.workspaceId, run, 'generate', 'RUNNING');
    }

    const hints = IcpHintsSchema.parse(generation.hints ?? {});
    const cap = (s: string | null, n: number) => (s ? s.slice(0, n) : null);
    const vars: IcpGenerateVars = {
      profile: {
        name: profile.name.slice(0, 200),
        summary: cap(profile.summary, 800),
        valueProposition: cap(profile.valueProposition, 400),
        industriesServed: profile.industriesServed.slice(0, 20).map((s) => s.slice(0, 80)),
        targetMarkets: profile.targetMarkets.slice(0, 20).map((s) => s.slice(0, 120)),
        differentiators: (Array.isArray(profile.differentiators) ? profile.differentiators : [])
          .filter((d): d is string => typeof d === 'string')
          .slice(0, 12)
          .map((d) => d.slice(0, 200)),
      },
      offerings: profile.offerings.map((o) => ({
        id: o.id,
        name: o.name.slice(0, 120),
        type: o.type,
        description: cap(o.description, 600),
      })),
      hints: {
        bestCustomers: hints.bestCustomers,
        dealSize: hints.dealSize,
        countries: hints.countries,
        excludeCompanies: hints.excludeCompanies,
        notes: hints.notes,
      },
    };

    const result = await this.pipeline.run({
      task: 'icp.generate',
      context: vars,
      scope: {
        workspaceId: ref.workspaceId,
        actorUserId: ref.actorUserId,
        entity: { type: 'icp_generation', id: ref.generationId },
        ...(run ? { agentRunId: run } : {}),
      },
      gate: icpActionGate(vars),
      idempotencyKey: `icp-generation_${ref.generationId}`,
    });
    const effect = result.effects.find((e) => e.type === 'icp.create_drafts');
    if (!result.ok || !effect) {
      const transient =
        result.status === 'PROVIDER_ERROR' ||
        result.status === 'TIMEOUT' ||
        (result.status === 'BUDGET_BLOCKED' && result.errorCode === 'RATE_LIMITED');
      if (transient && !options.finalAttempt)
        throw new RetryableIcpError(result.errorCode ?? result.status);
      await this.fail(
        ref,
        transient || result.errorCode === 'AI_DISABLED' ? 'AI_UNAVAILABLE' : 'GENERATION_FAILED',
        'generate',
      );
      return 'failed';
    }
    if (run) {
      await this.agentRuns.step(ref.workspaceId, run, 'generate', 'SUCCEEDED');
      await this.agentRuns.step(ref.workspaceId, run, 'map-filters', 'SUCCEEDED');
    }

    const created = await db.$transaction(async (tx) => {
      const { count } = await tx.icpGeneration.updateMany({
        where: { id: ref.generationId, status: 'RUNNING' },
        data: { status: 'COMPLETED', finishedAt: new Date() },
      });
      if (count === 0) return null;
      const ids: string[] = [];
      for (const icp of effect.icps) {
        const row = await tx.icp.create({
          data: {
            workspaceId: ref.workspaceId,
            businessProfileId: generation.businessProfileId,
            name: icp.name,
            status: 'DRAFT',
            offeringIds: icp.offeringIds,
            firmographics: icp.firmographics as unknown as Prisma.InputJsonValue,
            exclusions: icp.exclusions as unknown as Prisma.InputJsonValue,
            painPoints: icp.painPoints,
            buyingTriggers: icp.buyingTriggers,
            rationale: icp.rationale,
            origin: 'AI',
            createdByUserId: ref.actorUserId,
          },
          select: { id: true },
        });
        // A new ICP is its own lineage (the DB trigger fills lineage_id = id).
        for (const [priority, p] of icp.personas.entries())
          await tx.targetSegment.create({
            data: {
              workspaceId: ref.workspaceId,
              icpId: row.id,
              name: p.name,
              titleKeywords: p.titleKeywords,
              seniorities: p.seniorities,
              departments: p.departments,
              painPoints: p.painPoints,
              goals: p.goals,
              priority,
            },
          });
        ids.push(row.id);
      }
      await tx.icpGeneration.updateMany({ where: { id: ref.generationId }, data: { icpIds: ids } });
      return ids;
    });
    if (!created) return 'skipped';
    if (run) {
      await this.agentRuns.step(ref.workspaceId, run, 'persist', 'SUCCEEDED');
      await this.agentRuns.finish(ref.workspaceId, run, 'SUCCEEDED');
    }
    if (generation.creditReservationId)
      await this.credits.settle(ref.workspaceId, generation.creditReservationId);
    this.logger.info(
      { workspaceId: ref.workspaceId, generationId: ref.generationId, icps: created.length },
      'ICP generation completed',
    );
    return 'completed';
  }

  /** FAILED with a stable code; credits released. Idempotent. */
  async fail(ref: IcpJobRef, code: IcpGenerationErrorCode, step: string): Promise<void> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const generation = await db.icpGeneration.findFirst({
      where: { id: ref.generationId, workspaceId: ref.workspaceId },
      select: { agentRunId: true, creditReservationId: true },
    });
    if (!generation) return;
    const { count } = await db.icpGeneration.updateMany({
      where: { id: ref.generationId, status: { in: ['QUEUED', 'RUNNING'] } },
      data: {
        status: 'FAILED',
        errorCode: code,
        errorMessage: ERRORS[code],
        finishedAt: new Date(),
        creditsMilli: 0,
      },
    });
    if (count === 0) return;
    if (generation.agentRunId) {
      await this.agentRuns.step(ref.workspaceId, generation.agentRunId, step, 'FAILED', code);
      await this.agentRuns.finish(ref.workspaceId, generation.agentRunId, 'FAILED');
    }
    if (generation.creditReservationId)
      await this.credits.release(ref.workspaceId, generation.creditReservationId, 'FAILED');
    this.logger.info(
      { workspaceId: ref.workspaceId, generationId: ref.generationId, errorCode: code },
      'ICP generation failed',
    );
  }
}
