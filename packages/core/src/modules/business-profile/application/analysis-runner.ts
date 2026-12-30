import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { AgentRunRecorder } from '../../../platform/ai/agent-runs.js';
import { type ActionGate, AiActionPipeline } from '../../../platform/ai/pipeline.js';
import {
  type BusinessProfileExtraction,
  type GroundingReport,
  groundingReport,
  type WebsiteExtractVars,
} from '../../../platform/ai/prompts/website-extract/v1.js';
import {
  ANALYSIS_FINISHED,
  type AnalysisFinishedEvent,
} from '../../../platform/events/domain-events.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import { CreditsService } from '../../billing/index.js';
import {
  ANALYSIS_ERRORS,
  type AnalysisErrorCode,
  CONTENT_RETENTION_DAYS,
  mergeProfileFields,
  PAGE_PRIORITY,
  planOfferings,
  type ProfileFields,
} from '../domain/index.js';
import { type AnalysisJobRef, AnalysisJobs } from '../infrastructure/analysis-jobs.js';
import { CrawlError, type PageFetcher, WebsiteCrawler } from '../infrastructure/crawler.js';
import {
  columnsOf,
  fieldsOf,
  parseStoredExtraction,
  type ProfileRow,
  profileSelect,
  type StoredExtraction,
} from './profile-mapper.js';

/** DI token for the page fetcher: SafeFetch, or the fixture sites in front of it in fake mode. */
export const PAGE_FETCHER = Symbol.for('lga.PageFetcher');

/** Thrown for a transient failure the job should retry (provider down, rate limited). */
export class RetryableAnalysisError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'RetryableAnalysisError';
  }
}

/** AIC-ACT-WEB (15 §6): the only effect is writing the profile's review state. */
type WebEffect = {
  type: 'business_profile.write_review';
  unverified: GroundingReport;
  allUnverified: boolean;
};

export function websiteActionGate(
  vars: WebsiteExtractVars,
): ActionGate<BusinessProfileExtraction, WebEffect> {
  return {
    allowed: ['business_profile.write_review'],
    decide: (output, ctx) => [
      {
        type: 'business_profile.write_review',
        unverified: groundingReport(vars, output),
        // Suspected injection: everything is written for review, flagged unverified (15 §6).
        allUnverified: ctx.injectionSuspected,
      },
    ],
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE = ['QUEUED', 'CRAWLING', 'EXTRACTING'] as const;

type Outcome = 'completed' | 'failed' | 'skipped' | 'next';

/**
 * Worker side of the Website Analyst (05-ai-orchestration §3): `website.crawl` reads the site,
 * `website.extract` runs the AI task and merges the result. Both are idempotent per analysis:
 * they act only from the expected status, so a redelivered job is a no-op. System context with
 * the workspace id from the job envelope (09-multi-tenancy §6).
 */
@Injectable()
export class AnalysisRunner {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pipeline: AiActionPipeline,
    private readonly agentRuns: AgentRunRecorder,
    private readonly credits: CreditsService,
    private readonly jobs: AnalysisJobs,
    @Inject(PAGE_FETCHER) private readonly fetcher: PageFetcher,
    private readonly events: EventEmitter2,
    @InjectPinoLogger(AnalysisRunner.name) private readonly logger: PinoLogger,
  ) {}

  async crawl(ref: AnalysisJobRef): Promise<Outcome> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const analysis = await db.websiteAnalysis.findFirst({
      where: { id: ref.analysisId, workspaceId: ref.workspaceId },
      select: {
        status: true,
        source: true,
        agentRunId: true,
        startedAt: true,
        businessProfileId: true,
        businessProfile: { select: { websiteUrl: true, deletedAt: true } },
      },
    });
    if (!analysis || (analysis.status !== 'QUEUED' && analysis.status !== 'CRAWLING'))
      return 'skipped';
    if (analysis.source === 'PASTED_TEXT') {
      await this.jobs.enqueue('extract', ref);
      return 'next';
    }
    if (analysis.businessProfile.deletedAt) {
      await this.fail(ref, 'SITE_UNREACHABLE', 'crawl');
      return 'failed';
    }

    // (Re)start: a retried crawl replaces what an earlier attempt read.
    await db.websiteAnalysis.updateMany({
      where: { id: ref.analysisId, status: { in: ['QUEUED', 'CRAWLING'] } },
      data: {
        status: 'CRAWLING',
        startedAt: analysis.startedAt ?? new Date(),
        pagesDiscovered: 0,
        pagesFetched: 0,
      },
    });
    await db.crawledPage.deleteMany({ where: { analysisId: ref.analysisId } });
    if (analysis.agentRunId)
      await this.agentRuns.step(ref.workspaceId, analysis.agentRunId, 'crawl', 'RUNNING');

    let pages: Awaited<ReturnType<WebsiteCrawler['crawl']>>['pages'];
    try {
      const result = await new WebsiteCrawler(this.fetcher).crawl(
        analysis.businessProfile.websiteUrl,
        {
          discovered: async (count) => {
            await db.websiteAnalysis.updateMany({
              where: { id: ref.analysisId },
              data: { pagesDiscovered: count },
            });
          },
          fetched: async (page) => {
            await db.crawledPage.create({
              data: {
                workspaceId: ref.workspaceId,
                analysisId: ref.analysisId,
                businessProfileId: analysis.businessProfileId,
                url: page.url,
                pageType: page.pageType,
                title: page.title,
                contentText: page.text,
                contentHash: page.contentHash,
                httpStatus: page.httpStatus,
                hiddenTextFound: page.hiddenTextFound,
              },
            });
            await db.websiteAnalysis.updateMany({
              where: { id: ref.analysisId },
              data: { pagesFetched: { increment: 1 } },
            });
          },
        },
        { workspaceId: ref.workspaceId },
      );
      pages = result.pages;
    } catch (error) {
      if (error instanceof CrawlError) {
        await this.fail(ref, error.code, 'crawl');
        return 'failed';
      }
      throw error;
    }

    const { count } = await db.websiteAnalysis.updateMany({
      where: { id: ref.analysisId, status: 'CRAWLING' },
      data: {
        status: 'EXTRACTING',
        pagesDiscovered: pages.length,
        pagesFetched: pages.length,
        pages: pages.map((p) => ({
          url: p.url,
          pageType: p.pageType,
          title: p.title,
          contentHash: p.contentHash,
        })) as unknown as Prisma.InputJsonValue,
      },
    });
    if (count === 0) return 'skipped';
    if (analysis.agentRunId) {
      await this.agentRuns.step(ref.workspaceId, analysis.agentRunId, 'crawl', 'SUCCEEDED');
      await this.agentRuns.step(ref.workspaceId, analysis.agentRunId, 'clean', 'SUCCEEDED');
    }
    this.logger.info(
      { workspaceId: ref.workspaceId, analysisId: ref.analysisId, pages: pages.length },
      'Website crawled',
    );
    await this.jobs.enqueue('extract', ref);
    return 'next';
  }

  async extract(ref: AnalysisJobRef, options: { finalAttempt: boolean }): Promise<Outcome> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const analysis = await db.websiteAnalysis.findFirst({
      where: { id: ref.analysisId, workspaceId: ref.workspaceId },
      select: {
        status: true,
        source: true,
        agentRunId: true,
        creditReservationId: true,
        businessProfileId: true,
        startedAt: true,
      },
    });
    if (!analysis) return 'skipped';
    if (analysis.status === 'QUEUED' && analysis.source === 'PASTED_TEXT') {
      await db.websiteAnalysis.updateMany({
        where: { id: ref.analysisId, status: 'QUEUED' },
        data: { status: 'EXTRACTING', startedAt: analysis.startedAt ?? new Date() },
      });
    } else if (analysis.status !== 'EXTRACTING') {
      return 'skipped';
    }

    const pages = (
      await db.crawledPage.findMany({
        where: { analysisId: ref.analysisId, contentText: { not: null } },
        select: { url: true, pageType: true, title: true, contentText: true, contentHash: true },
        orderBy: { fetchedAt: 'asc' },
      })
    ).sort((a, b) => PAGE_PRIORITY[a.pageType] - PAGE_PRIORITY[b.pageType]);
    if (!pages.length) {
      await this.fail(ref, 'SITE_UNREADABLE', 'extract');
      return 'failed';
    }
    const profile = (await db.businessProfile.findFirst({
      where: { id: analysis.businessProfileId, workspaceId: ref.workspaceId },
      select: profileSelect,
    })) as ProfileRow | null;
    if (!profile) return 'skipped';
    if (analysis.agentRunId)
      await this.agentRuns.step(ref.workspaceId, analysis.agentRunId, 'extract', 'RUNNING');

    // Unchanged site (same page hashes as the last completed analysis): reuse its extraction,
    // no LLM call and no charge (ARCHITECTURE §12.4).
    const previous = await this.previousIfUnchanged(ref, analysis.businessProfileId, pages);
    let stored: StoredExtraction;
    if (previous) {
      stored = { ...previous.extraction, reusedFromAnalysisId: previous.id };
    } else {
      const vars: WebsiteExtractVars = {
        site: { name: profile.name, url: profile.websiteUrl },
        pages: pages.map((p, i) => ({
          id: `p${i + 1}`,
          url: p.url,
          pageType: p.pageType,
          title: p.title,
          text: p.contentText!,
        })),
      };
      const result = await this.pipeline.run({
        task: 'website.extract',
        context: vars,
        scope: {
          workspaceId: ref.workspaceId,
          actorUserId: ref.actorUserId,
          entity: { type: 'website_analysis', id: ref.analysisId },
          ...(analysis.agentRunId ? { agentRunId: analysis.agentRunId } : {}),
        },
        gate: websiteActionGate(vars),
        idempotencyKey: `website-analysis_${ref.analysisId}`,
      });
      if (!result.ok || !result.output) {
        const transient =
          result.status === 'PROVIDER_ERROR' ||
          result.status === 'TIMEOUT' ||
          (result.status === 'BUDGET_BLOCKED' && result.errorCode === 'RATE_LIMITED');
        if (transient && !options.finalAttempt)
          throw new RetryableAnalysisError(result.errorCode ?? result.status);
        await this.fail(
          ref,
          transient || result.errorCode === 'AI_DISABLED' ? 'AI_UNAVAILABLE' : 'EXTRACTION_FAILED',
          'extract',
        );
        return 'failed';
      }
      const effect = result.effects.find((e) => e.type === 'business_profile.write_review');
      if (!effect) {
        await this.fail(ref, 'EXTRACTION_FAILED', 'extract');
        return 'failed';
      }
      const output = result.output;
      if (output.insufficientContent && !output.summary.trim() && !output.offerings.length) {
        await this.fail(ref, 'SITE_UNREADABLE', 'extract');
        return 'failed';
      }
      const all = effect.allUnverified;
      stored = {
        output,
        unverified: {
          offerings: (all ? output.offerings.map((_, i) => i) : effect.unverified.offerings).map(
            (i) => output.offerings[i]!.name,
          ),
          proofPoints: all ? output.proofPoints.map((_, i) => i) : effect.unverified.proofPoints,
        },
        aiRunId: result.aiRunId,
        pageUrls: Object.fromEntries(vars.pages.map((p) => [p.id, p.url])),
        injectionSuspected: result.injectionSuspected,
      };
    }

    const persisted = await this.persist(ref, profile, stored, Boolean(previous));
    if (!persisted) return 'skipped';
    if (analysis.agentRunId) {
      await this.agentRuns.step(ref.workspaceId, analysis.agentRunId, 'extract', 'SUCCEEDED');
      await this.agentRuns.step(ref.workspaceId, analysis.agentRunId, 'persist', 'SUCCEEDED');
      await this.agentRuns.finish(ref.workspaceId, analysis.agentRunId, 'SUCCEEDED');
    }
    if (analysis.creditReservationId) {
      // An unchanged site costs nothing: the reservation is released, not settled.
      if (previous)
        await this.credits.release(ref.workspaceId, analysis.creditReservationId, 'CANCELLED');
      else await this.credits.settle(ref.workspaceId, analysis.creditReservationId);
    }
    this.logger.info(
      {
        workspaceId: ref.workspaceId,
        analysisId: ref.analysisId,
        reused: Boolean(previous),
        offerings: stored.output.offerings.length,
      },
      'Website analysis completed',
    );
    this.finished(ref, 'COMPLETED');
    return 'completed';
  }

  private finished(ref: AnalysisJobRef, status: AnalysisFinishedEvent['status']): void {
    this.events.emit(ANALYSIS_FINISHED, {
      workspaceId: ref.workspaceId,
      analysisId: ref.analysisId,
      status,
    } satisfies AnalysisFinishedEvent);
  }

  /** Mark the analysis FAILED with a stable code; give the credits back. Idempotent. */
  async fail(ref: AnalysisJobRef, code: AnalysisErrorCode, step: string): Promise<void> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const now = new Date();
    const analysis = await db.websiteAnalysis.findFirst({
      where: { id: ref.analysisId, workspaceId: ref.workspaceId },
      select: { businessProfileId: true, agentRunId: true, creditReservationId: true },
    });
    if (!analysis) return;
    const failed = await db.$transaction(async (tx) => {
      const { count } = await tx.websiteAnalysis.updateMany({
        where: { id: ref.analysisId, status: { in: [...ACTIVE] } },
        data: {
          status: 'FAILED',
          errorCode: code,
          errorMessage: ANALYSIS_ERRORS[code],
          finishedAt: now,
          creditsMilli: 0,
          contentPurgeAfter: new Date(now.getTime() + CONTENT_RETENTION_DAYS * DAY_MS),
        },
      });
      if (count === 0) return false;
      // A first analysis that fails leaves the profile FAILED; a failed re-analysis keeps the
      // reviewed profile as it was.
      await tx.businessProfile.updateMany({
        where: { id: analysis.businessProfileId, status: 'ANALYZING' },
        data: { status: 'FAILED' },
      });
      return true;
    });
    if (!failed) return;
    if (analysis.agentRunId) {
      await this.agentRuns.step(ref.workspaceId, analysis.agentRunId, step, 'FAILED', code);
      await this.agentRuns.finish(ref.workspaceId, analysis.agentRunId, 'FAILED');
    }
    if (analysis.creditReservationId)
      await this.credits.release(ref.workspaceId, analysis.creditReservationId, 'FAILED');
    this.logger.info(
      { workspaceId: ref.workspaceId, analysisId: ref.analysisId, errorCode: code },
      'Website analysis failed',
    );
    this.finished(ref, 'FAILED');
  }

  private async previousIfUnchanged(
    ref: AnalysisJobRef,
    profileId: string,
    pages: Array<{ contentHash: string }>,
  ): Promise<{ id: string; extraction: StoredExtraction } | null> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const last = await db.websiteAnalysis.findFirst({
      where: {
        businessProfileId: profileId,
        status: 'COMPLETED',
        id: { not: ref.analysisId },
        source: 'CRAWL',
      },
      orderBy: { finishedAt: 'desc' },
      select: { id: true, pages: true, extraction: true, source: true },
    });
    const extraction = parseStoredExtraction(last?.extraction);
    if (!last || !extraction) return null;
    const before = new Set(
      (Array.isArray(last.pages) ? (last.pages as Array<{ contentHash?: string }>) : []).map(
        (p) => p.contentHash,
      ),
    );
    const now = new Set(pages.map((p) => p.contentHash));
    if (before.size === 0 || before.size !== now.size || [...now].some((h) => !before.has(h)))
      return null;
    return { id: last.id, extraction };
  }

  /** Merge into the profile (never over user edits) and complete the analysis, atomically. */
  private async persist(
    ref: AnalysisJobRef,
    profile: ProfileRow,
    stored: StoredExtraction,
    reused: boolean,
  ): Promise<boolean> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const output = stored.output;
    const pageUrls = stored.pageUrls ?? {};
    const unverifiedProof = new Set(stored.unverified.proofPoints);
    const incoming: ProfileFields = {
      summary: output.summary.trim() || null,
      valueProposition: output.valueProposition.trim() || null,
      industriesServed: output.industriesServed,
      targetMarkets: output.targetMarkets,
      differentiators: output.differentiators,
      proofPoints: output.proofPoints.map((p, i) => ({
        text: p.text,
        kind: p.kind,
        sourceUrl: pageUrls[p.sourcePageId] ?? null,
        ...(unverifiedProof.has(i) ? { unverified: true } : {}),
      })),
      toneOfVoice:
        output.toneOfVoice.description.trim() || output.toneOfVoice.traits.length
          ? output.toneOfVoice
          : null,
    };
    const merged = mergeProfileFields(fieldsOf(profile), profile.editedFields, incoming);
    const now = new Date();

    return db.$transaction(async (tx) => {
      const { count } = await tx.websiteAnalysis.updateMany({
        where: { id: ref.analysisId, status: 'EXTRACTING' },
        data: {
          status: 'COMPLETED',
          extraction: stored as unknown as Prisma.InputJsonValue,
          finishedAt: now,
          contentPurgeAfter: new Date(now.getTime() + CONTENT_RETENTION_DAYS * DAY_MS),
          ...(reused ? { creditsMilli: 0 } : {}),
        },
      });
      if (count === 0) return false;

      const current = await tx.offering.findMany({
        where: { businessProfileId: profile.id },
        select: { id: true, name: true, origin: true, archivedAt: true, sortOrder: true },
      });
      const plan = planOfferings(
        current.map((o) => ({ ...o, archived: o.archivedAt !== null })),
        output.offerings.map((o) => ({
          name: o.name,
          type: o.type,
          description: o.description.trim() || null,
          keyFeatures: o.keyFeatures,
          useCases: o.useCases,
        })),
      );
      for (const o of plan.create)
        await tx.offering.create({
          data: {
            workspaceId: ref.workspaceId,
            businessProfileId: profile.id,
            type: o.type,
            name: o.name,
            description: o.description,
            keyFeatures: o.keyFeatures,
            useCases: o.useCases,
            origin: 'AI',
            sortOrder: o.sortOrder,
          },
        });
      for (const u of plan.update)
        await tx.offering.updateMany({
          where: { id: u.id, origin: 'AI', archivedAt: null },
          data: {
            type: u.data.type,
            description: u.data.description,
            keyFeatures: u.data.keyFeatures,
            useCases: u.data.useCases,
          },
        });
      if (plan.archive.length)
        await tx.offering.updateMany({
          where: { id: { in: plan.archive }, origin: 'AI', archivedAt: null },
          data: { archivedAt: now },
        });

      await tx.businessProfile.updateMany({
        where: { id: profile.id },
        data: {
          ...columnsOf(merged.fields, profile.brandVoice),
          lastAnalyzedAt: now,
          rowVersion: { increment: 1 },
        },
      });
      // First analysis (or a retry after a failed one): the profile is now ready for review.
      await tx.businessProfile.updateMany({
        where: { id: profile.id, status: { in: ['ANALYZING', 'FAILED'] } },
        data: { status: 'DRAFT' },
      });
      return true;
    });
  }
}
