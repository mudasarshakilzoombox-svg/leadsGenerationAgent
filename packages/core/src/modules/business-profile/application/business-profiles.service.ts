import { isIP } from 'node:net';
import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type {
  AnalysisRun,
  BrandVoice,
  AnalyzeBusinessProfileRequest,
  BusinessProfileDetail,
  CreateBusinessProfileRequest,
  CreateBusinessProfileResponse,
  UpdateBusinessProfileRequest,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { AgentRunRecorder } from '../../../platform/ai/agent-runs.js';
import {
  BUSINESS_PROFILE_CONFIRMED,
  type BusinessProfileConfirmedEvent,
} from '../../../platform/events/domain-events.js';
import { CREDIT_COSTS_MILLI } from '../../../platform/billing/plans.js';
import { staleVersion } from '../../../platform/http/etag.js';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import { SafeFetchError } from '../../../security/address-policy.js';
import { assertFetchableUrl } from '../../../security/safe-fetch.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { CreditsService, limitLockKey, PlanLimitPolicy } from '../../billing/index.js';
import { ACTIVE_STATUSES, editedKeys, type ProfileFields, siteScopeOf } from '../domain/index.js';
import { contentHashOf } from '../infrastructure/html-text.js';
import { AnalysisJobs } from '../infrastructure/analysis-jobs.js';
import {
  brandVoiceOf,
  columnsOf,
  fieldsOf,
  type ProfileRow,
  profileSelect,
} from './profile-mapper.js';
import { BusinessProfileQueries } from './business-profile.queries.js';

const ANALYZE_LIMIT = { scope: 'ws:website-analysis', limit: 20, windowSeconds: 60 * 60 } as const;

/** "acme.com" → "https://acme.com"; validated by the SafeFetch URL policy (BIZ-01 AC1). */
export function parseWebsiteUrl(input: string): URL {
  const raw = /^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`;
  const invalid = (detail: string) =>
    new DomainError('UNPROCESSABLE', detail, {
      errors: [{ pointer: '/websiteUrl', code: 'invalid_url', message: detail }],
    });
  let url: URL;
  try {
    url = assertFetchableUrl(raw);
  } catch (error) {
    if (error instanceof SafeFetchError)
      throw invalid('Enter a public website address, like https://example.com.');
    throw error;
  }
  if (isIP(url.hostname.replace(/^\[|\]$/g, '')))
    throw invalid("Use the website's domain name, not an IP address.");
  return url;
}

/** Archived profiles are read-only (P1.2): unarchive first. */
export function assertNotArchived(row: { archivedAt: Date | null }): void {
  if (row.archivedAt)
    throw new DomainError('CONFLICT', 'This business is archived. Unarchive it to make changes.');
}

export type Tx = Parameters<Parameters<WorkspaceAccess['db']['$transaction']>[0]>[0];

/**
 * Business profiles and website analysis requests (BIZ-01 to BIZ-03). API side: validates,
 * writes the DB state, then enqueues the crawl or extraction after commit (ADR-0005). The AI
 * work happens in the worker (`AnalysisRunner`).
 */
@Injectable()
export class BusinessProfilesService {
  constructor(
    private readonly audit: AuditService,
    private readonly credits: CreditsService,
    private readonly limits: PlanLimitPolicy,
    private readonly limiter: RateLimiter,
    private readonly agentRuns: AgentRunRecorder,
    private readonly jobs: AnalysisJobs,
    private readonly queries: BusinessProfileQueries,
    private readonly events: EventEmitter2,
  ) {}

  async create(
    access: WorkspaceAccess,
    input: CreateBusinessProfileRequest,
    meta: RequestMeta,
  ): Promise<CreateBusinessProfileResponse> {
    const url = parseWebsiteUrl(input.websiteUrl);
    const scope = siteScopeOf(url);
    const analyze = input.analyze ?? true;
    if (analyze)
      await this.limiter.consume(
        ANALYZE_LIMIT,
        access.workspaceId,
        'Too many website analyses recently. Try again later.',
      );
    const limit = await this.limits.limitFor(access.workspaceId, 'businessProfiles');

    let created: { profileId: string; analysisId: string | null };
    try {
      created = await access.db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${limitLockKey(access.workspaceId, 'businessProfiles')}, 0))`;
        const used = await tx.businessProfile.count({
          where: { deletedAt: null, archivedAt: null },
        });
        this.limits.assertWithin(
          'businessProfiles',
          used,
          limit,
          'Upgrade your plan to add another business.',
        );
        const profile = await tx.businessProfile.create({
          data: {
            workspaceId: access.workspaceId,
            name: input.name,
            websiteUrl: scope.startUrl,
            domain: scope.siteKey,
            status: analyze ? 'ANALYZING' : 'DRAFT',
          },
          select: { id: true },
        });
        await this.audit.record(
          {
            action: 'business_profile.created',
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            targetType: 'business_profile',
            targetId: profile.id,
            metadata: { analyze },
          },
          meta,
          tx,
        );
        const analysisId = analyze
          ? await this.createAnalysis(tx, access, profile.id, { creditsMilli: 0 }, meta)
          : null;
        return { profileId: profile.id, analysisId };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new DomainError(
          'CONFLICT',
          `A business profile for ${scope.siteKey} already exists.`,
          {
            errors: [{ pointer: '/websiteUrl', code: 'duplicate', message: 'Already added.' }],
          },
        );
      throw error;
    }

    if (created.analysisId) await this.enqueue('crawl', access, created.analysisId, meta);
    const profile = await this.queries.detail(access, created.profileId);
    return { profile, analysis: profile.latestAnalysis };
  }

  /**
   * Start an analysis: a crawl of the website, or an extraction of pasted text. The first
   * completed analysis of a profile is free; later ones reserve 20 credits (PRD §8.4).
   */
  async analyze(
    access: WorkspaceAccess,
    profileId: string,
    input: AnalyzeBusinessProfileRequest,
    meta: RequestMeta,
  ): Promise<AnalysisRun> {
    const profile = await this.queries.profileOrThrow(access, profileId);
    assertNotArchived(profile);
    await this.limiter.consume(
      ANALYZE_LIMIT,
      access.workspaceId,
      'Too many website analyses recently. Try again later.',
    );
    const pasted = input.pastedText;
    let reservation: { id: string } | null = null;

    const analysisId = await access.db
      .$transaction(async (tx) => {
        // Serialise per profile so two clicks cannot start two analyses.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`analysis:${profile.id}`}, 0))`;
        const running = await tx.websiteAnalysis.count({
          where: { businessProfileId: profile.id, status: { in: [...ACTIVE_STATUSES] } },
        });
        if (running)
          throw new DomainError('CONFLICT', 'An analysis of this business is already running.');
        const completed = await tx.websiteAnalysis.count({
          where: { businessProfileId: profile.id, status: 'COMPLETED' },
        });
        const creditsMilli = completed === 0 ? 0 : CREDIT_COSTS_MILLI.WEBSITE_ANALYSIS;

        const id = await this.createAnalysis(
          tx,
          access,
          profile.id,
          {
            creditsMilli,
            ...(pasted ? { pasted: { text: pasted, url: profile.websiteUrl } } : {}),
          },
          meta,
        );
        if (creditsMilli > 0) {
          reservation = await this.credits.reserve({
            workspaceId: access.workspaceId,
            action: 'WEBSITE_ANALYSIS',
            millicredits: creditsMilli,
            idempotencyKey: `website-analysis_${id}`,
          });
          if (!reservation)
            throw new DomainError(
              'CREDITS_INSUFFICIENT',
              'Re-analysing a website uses 20 credits. Buying credits arrives with billing (Phase 2).',
              { extensions: { required: creditsMilli / 1000 } },
            );
          await tx.websiteAnalysis.update({
            where: { id, workspaceId: access.workspaceId },
            data: { creditReservationId: reservation.id },
          });
        }
        // Only a profile that has never been analysed shows ANALYZING; a re-analysis keeps the
        // reviewed profile visible while it runs.
        if (profile.status === 'FAILED' || (profile.status === 'DRAFT' && !profile.lastAnalyzedAt))
          await tx.businessProfile.update({
            where: { id: profile.id, workspaceId: access.workspaceId },
            data: { status: 'ANALYZING' },
          });
        return id;
      })
      .catch(async (error: unknown) => {
        const held = reservation;
        if (held) await this.credits.release(held.id);
        throw error;
      });

    await this.enqueue(pasted ? 'extract' : 'crawl', access, analysisId, meta);
    return this.queries.analysis(access, analysisId);
  }

  /**
   * Profile edits (BIZ-03 AC2, BIZ-05, P1.2): reviewed fields are marked "edited" so re-analysis
   * keeps them; the name and the user-only brand voice fields are never touched by the AI.
   */
  async update(
    access: WorkspaceAccess,
    profileId: string,
    patch: UpdateBusinessProfileRequest,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<BusinessProfileDetail> {
    await access.db.$transaction(async (tx) => {
      const row = await this.lockedProfile(tx, access, profileId, expectedVersion);
      assertNotArchived(row);

      const { name, brandVoice, ...review } = patch;
      const current = fieldsOf(row);
      // A proof point the user saved is the user's: the contract has no "unverified" marker.
      const next: ProfileFields = { ...current, ...(review as Partial<ProfileFields>) };
      const changed = editedKeys(current, review);
      const voiceBefore = brandVoiceOf(row.brandVoice);
      const voiceChanged = Object.entries(brandVoice ?? {})
        .filter(
          ([key, value]) =>
            JSON.stringify(value) !== JSON.stringify(voiceBefore[key as keyof BrandVoice]),
        )
        .map(([key]) => `brandVoice.${key}`);
      const nameChanged = name !== undefined && name !== row.name;
      if (!changed.length && !voiceChanged.length && !nameChanged) return;

      const voice = {
        ...((row.brandVoice ?? {}) as Record<string, unknown>),
        ...(brandVoice ?? {}),
      };
      const { count } = await tx.businessProfile.updateMany({
        where: { id: profileId, workspaceId: access.workspaceId, rowVersion: expectedVersion },
        data: {
          ...columnsOf(next, voice),
          ...(nameChanged ? { name } : {}),
          editedFields: [...new Set([...row.editedFields, ...changed])],
          // Entering the details by hand after a failed analysis puts the profile in review.
          ...(row.status === 'FAILED' && changed.length ? { status: 'DRAFT' as const } : {}),
          rowVersion: { increment: 1 },
        },
      });
      if (count === 0) throw staleVersion();
      await this.audit.record(
        {
          action: 'business_profile.updated',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'business_profile',
          targetId: profileId,
          metadata: {
            fields: [...(nameChanged ? ['name'] : []), ...changed, ...voiceChanged].join(','),
          },
        },
        meta,
        tx,
      );
    });
    return this.queries.detail(access, profileId);
  }

  /** BIZ-06: archiving frees a plan slot; the profile becomes read-only (PRD §8.3). */
  async archive(
    access: WorkspaceAccess,
    profileId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<BusinessProfileDetail> {
    await access.db.$transaction(async (tx) => {
      const row = await this.lockedProfile(tx, access, profileId, expectedVersion);
      if (row.archivedAt) return;
      const running = await tx.websiteAnalysis.count({
        where: { businessProfileId: profileId, status: { in: [...ACTIVE_STATUSES] } },
      });
      if (running)
        throw new DomainError(
          'CONFLICT',
          'An analysis of this business is running. Archive it when the analysis has finished.',
        );
      await this.setArchived(tx, access, profileId, expectedVersion, new Date(), meta);
    });
    return this.queries.detail(access, profileId);
  }

  /** Unarchiving takes a plan slot again: checked under the same lock as creating. */
  async unarchive(
    access: WorkspaceAccess,
    profileId: string,
    expectedVersion: number,
    meta: RequestMeta,
  ): Promise<BusinessProfileDetail> {
    const limit = await this.limits.limitFor(access.workspaceId, 'businessProfiles');
    await access.db.$transaction(async (tx) => {
      const lockKey = limitLockKey(access.workspaceId, 'businessProfiles');
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      const row = await this.lockedProfile(tx, access, profileId, expectedVersion);
      if (!row.archivedAt) return;
      const used = await tx.businessProfile.count({
        where: { deletedAt: null, archivedAt: null },
      });
      this.limits.assertWithin(
        'businessProfiles',
        used,
        limit,
        'Archive another business or upgrade your plan to restore this one.',
      );
      await this.setArchived(tx, access, profileId, expectedVersion, null, meta);
    });
    return this.queries.detail(access, profileId);
  }

  private async lockedProfile(
    tx: Tx,
    access: WorkspaceAccess,
    profileId: string,
    expectedVersion: number,
  ): Promise<ProfileRow> {
    const row = (await tx.businessProfile.findFirst({
      where: { id: profileId, workspaceId: access.workspaceId, deletedAt: null },
      select: profileSelect,
    })) as ProfileRow | null;
    if (!row) throw new DomainError('NOT_FOUND', 'Business profile not found.');
    if (row.rowVersion !== expectedVersion) throw staleVersion();
    return row;
  }

  private async setArchived(
    tx: Tx,
    access: WorkspaceAccess,
    profileId: string,
    expectedVersion: number,
    archivedAt: Date | null,
    meta: RequestMeta,
  ): Promise<void> {
    const { count } = await tx.businessProfile.updateMany({
      where: { id: profileId, workspaceId: access.workspaceId, rowVersion: expectedVersion },
      data: { archivedAt, rowVersion: { increment: 1 } },
    });
    if (count === 0) throw staleVersion();
    await this.audit.record(
      {
        action: archivedAt ? 'business_profile.archived' : 'business_profile.unarchived',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'business_profile',
        targetId: profileId,
      },
      meta,
      tx,
    );
  }

  /** "Looks right" (BIZ-03 AC3). ICP generation hooks onto this in P1.3. */
  async confirm(
    access: WorkspaceAccess,
    profileId: string,
    meta: RequestMeta,
  ): Promise<BusinessProfileDetail> {
    const profile = await this.queries.profileOrThrow(access, profileId);
    assertNotArchived(profile);
    if (profile.status === 'READY') return this.queries.detail(access, profileId);
    if (profile.status !== 'DRAFT')
      throw new DomainError(
        'ILLEGAL_STATE_TRANSITION',
        profile.status === 'ANALYZING'
          ? 'Wait for the analysis to finish, then review the profile.'
          : 'Fix the profile first: retry the analysis or enter the details manually.',
      );
    await access.db.$transaction(async (tx) => {
      const { count } = await tx.businessProfile.updateMany({
        where: { id: profileId, workspaceId: access.workspaceId, status: 'DRAFT' },
        data: { status: 'READY', rowVersion: { increment: 1 } },
      });
      if (count === 0) throw staleVersion();
      await this.audit.record(
        {
          action: 'business_profile.confirmed',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'business_profile',
          targetId: profileId,
        },
        meta,
        tx,
      );
    });
    // After commit: the ICP Strategist proposes ICPs (ICP-01 AC1). The icp module listens.
    const event: BusinessProfileConfirmedEvent = {
      workspaceId: access.workspaceId,
      businessProfileId: profileId,
      actorUserId: access.userId,
      requestId: meta.requestId ?? 'api',
    };
    await this.events.emitAsync(BUSINESS_PROFILE_CONFIRMED, event);
    return this.queries.detail(access, profileId);
  }

  private async createAnalysis(
    tx: Tx,
    access: WorkspaceAccess,
    profileId: string,
    options: { creditsMilli: number; pasted?: { text: string; url: string } },
    meta: RequestMeta,
  ): Promise<string> {
    const analysis = await tx.websiteAnalysis.create({
      data: {
        workspaceId: access.workspaceId,
        businessProfileId: profileId,
        status: 'QUEUED',
        source: options.pasted ? 'PASTED_TEXT' : 'CRAWL',
        creditsMilli: options.creditsMilli,
        triggeredByUserId: access.userId,
        ...(options.pasted ? { pagesDiscovered: 1, pagesFetched: 1 } : {}),
      },
      select: { id: true },
    });
    const agentRunId = await this.agentRuns.create(tx, {
      workspaceId: access.workspaceId,
      agentType: 'WEBSITE_ANALYST',
      entity: { type: 'website_analysis', id: analysis.id },
      createdByUserId: access.userId,
      ...(options.pasted ? { skip: ['crawl', 'clean'] } : {}),
    });
    await tx.websiteAnalysis.update({
      where: { id: analysis.id, workspaceId: access.workspaceId },
      data: { agentRunId },
    });
    if (options.pasted) {
      // Pasted text is analysed like one page of the site (BIZ-02 AC3).
      await tx.crawledPage.create({
        data: {
          workspaceId: access.workspaceId,
          analysisId: analysis.id,
          businessProfileId: profileId,
          url: options.pasted.url,
          pageType: 'OTHER',
          title: 'Text pasted by the user',
          contentText: options.pasted.text,
          contentHash: contentHashOf(options.pasted.text),
          httpStatus: 200,
        },
      });
    }
    await this.audit.record(
      {
        action: 'business_profile.analysis_requested',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'website_analysis',
        targetId: analysis.id,
        metadata: {
          businessProfileId: profileId,
          source: options.pasted ? 'PASTED_TEXT' : 'CRAWL',
          credits: options.creditsMilli / 1000,
        },
      },
      meta,
      tx,
    );
    return analysis.id;
  }

  private async enqueue(
    stage: 'crawl' | 'extract',
    access: WorkspaceAccess,
    analysisId: string,
    meta: RequestMeta,
  ): Promise<void> {
    await this.jobs.enqueue(stage, {
      workspaceId: access.workspaceId,
      analysisId,
      actorUserId: access.userId,
      requestId: meta.requestId ?? 'api',
    });
  }
}
