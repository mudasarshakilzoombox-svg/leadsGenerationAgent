import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { type ActionGate, AiActionPipeline } from '../../../platform/ai/pipeline.js';
import {
  type ExtractedFact,
  type ResearchExtraction,
  type ResearchExtractVars,
  storableFacts,
} from '../../../platform/ai/prompts/research-extract/v1.js';
import {
  CONTACT_EMAIL_SET,
  type ContactEmailSetEvent,
} from '../../../platform/events/domain-events.js';
import { createTenantClient, type TenantClient } from '../../../tenancy/tenant-client.js';
import { CreditsService } from '../../billing/index.js';
import {
  CrawlError,
  PAGE_FETCHER,
  type PageFetcher,
  WebsiteCrawler,
} from '../../business-profile/index.js';
import { normalizeDomain, SuppressionChecker } from '../../compliance/index.js';
import { normalizeEmail } from '../../identity/domain/index.js';
import {
  type CompanyProfile,
  DataProviderAccess,
  type DataProviderKey,
  type FoundEmail,
  type ProviderCallContext,
  ProviderCaller,
  ProviderError,
} from '../../integrations/index.js';
import { isWebmailDomain, replaceFieldProvenance } from '../../prospecting/index.js';
import {
  companyEnrichmentCreditKey,
  emailFinderCreditKey,
  fillBlanks,
  provenanceValues,
  researchCreditKey,
  researchExpiry,
  researchIsFresh,
} from '../domain/index.js';
import type { EnrichmentJobRef } from '../infrastructure/enrichment-jobs.js';

/** Records per job run; the processor re-enqueues while more are pending. */
const BATCH = 50;
/** Homepage research is slower (fetch + AI): fewer per run. */
const RESEARCH_BATCH = 10;
/**
 * Failures only the key's owner can fix (the customer's Hunter key or plan; on our key, ours):
 * stop and clear the markers.
 */
const FATAL = new Set(['AUTH', 'NOT_CONNECTED', 'QUOTA_EXHAUSTED', 'PLAN_LIMITED']);
/** This record's request was wrong or its answer unreadable: skip it. */
const RECORD_FAILURES = new Set(['BAD_REQUEST', 'INVALID_RESPONSE']);

export interface EnrichmentRunResult {
  done: number;
  /** More records are pending: run again. */
  more: boolean;
  stopped: 'NO_DATA_PROVIDER' | 'PROVIDER_STOPPED' | 'NO_CREDITS' | null;
}

/** Credits held for one paid call on our own key (ADR-0055). */
interface CreditHold {
  reservationId: string;
}

/** AIC-ACT-RES (15 §6): the only effect is storing checked, sourced, company-level facts. */
type ResearchEffect = { type: 'research_facts.store'; facts: ExtractedFact[] };

export function researchActionGate(
  vars: ResearchExtractVars,
): ActionGate<ResearchExtraction, ResearchEffect> {
  return {
    allowed: ['research_facts.store'],
    // Suspected injection: nothing is stored (facts would be used in outreach).
    decide: (output, ctx) => [
      {
        type: 'research_facts.store',
        facts: ctx.injectionSuspected ? [] : storableFacts(vars, output),
      },
    ],
  };
}

/** Thrown for a transient research failure the job should retry (AI provider down). */
export class RetryableResearchError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'RetryableResearchError';
  }
}

/**
 * Worker side of enrichment (ADR-0050): `enrich.contact` (find email, ENR-01), `enrich.company`
 * (ENR-03) and `research.company` (homepage facts, ENR-04 basic). Each job works through its
 * pending markers in a workspace, one job per workspace at a time (fairness lease); every step
 * is idempotent and clears the record's marker last.
 */
@Injectable()
export class EnrichmentRunner {
  /** Replaceable in tests. */
  now: () => Date = () => new Date();
  private readonly crawler: WebsiteCrawler;

  constructor(
    private readonly prisma: PrismaService,
    private readonly caller: ProviderCaller,
    private readonly credits: CreditsService,
    private readonly dataProviders: DataProviderAccess,
    private readonly suppression: SuppressionChecker,
    private readonly pipeline: AiActionPipeline,
    private readonly events: EventEmitter2,
    @Inject(PAGE_FETCHER) fetcher: PageFetcher,
    @InjectPinoLogger(EnrichmentRunner.name) private readonly logger: PinoLogger,
  ) {
    this.crawler = new WebsiteCrawler(fetcher);
  }

  // ---------------------------------------------------------------- find email (ENR-01)

  async findEmails(
    ref: EnrichmentJobRef,
    keepAlive: () => Promise<void> = () => Promise.resolve(),
  ): Promise<EnrichmentRunResult> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const marker = { emailSearchRequestedAt: { not: null } } as const;
    const key = await this.dataProviders.forJob(db, ref.workspaceId);
    if (!key) return this.stop(ref, 'find-email', 'NO_DATA_PROVIDER');
    const pending = await db.contact.findMany({
      where: { workspaceId: ref.workspaceId, ...marker },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        status: true,
        deletedAt: true,
        lawfulBasis: true,
        company: { select: { domain: true, status: true } },
      },
      orderBy: [{ emailSearchRequestedAt: 'asc' }, { id: 'asc' }],
      take: BATCH,
    });
    // Suppressed since the request: never sent to the provider (CMP-01, Gate 2 F3).
    const suppressedDomains = (
      await this.suppression.check(ref.workspaceId, {
        domains: pending.flatMap((c) => (c.company ? [c.company.domain] : [])),
      })
    ).domains;
    let done = 0;
    let firstFound: string | null = null;
    for (const c of pending) {
      await keepAlive();
      const clear = () =>
        db.contact.updateMany({
          where: { id: c.id, workspaceId: ref.workspaceId },
          data: { emailSearchRequestedAt: null },
        });
      const domain = c.company?.domain;
      if (
        c.deletedAt ||
        c.email ||
        c.status !== 'ACTIVE' ||
        !domain ||
        c.company?.status !== 'ACTIVE' ||
        suppressedDomains.has(normalizeDomain(domain)) ||
        !c.firstName ||
        !c.lastName
      ) {
        await clear();
        continue;
      }
      // On our key: hold 1 credit; charged only when an address is stored (ADR-0055).
      const hold = await this.hold(key, ref, 'EMAIL_FINDER', {
        idempotencyKey: emailFinderCreditKey(c.id, this.now()),
        reference: { type: 'contact', id: c.id },
      });
      if (hold === 'NO_CREDITS') return this.stop(ref, 'find-email', 'NO_CREDITS');
      let found: FoundEmail | null;
      let dataSourceId: string | null;
      try {
        const call = await this.caller.call(
          {
            ...this.keyContext(key, ref),
            entityType: 'contact',
            entityId: c.id,
            provenance: { type: 'ENRICHMENT', lawfulBasis: c.lawfulBasis },
          },
          {
            name: 'email.find',
            run: (adapter, http) => {
              if (!adapter.emailFinder) throw new Error('The data provider cannot find emails');
              return adapter.emailFinder.findEmail(http, {
                firstName: c.firstName!.trim(),
                lastName: c.lastName!.trim(),
                domain,
              });
            },
            units: (v) => (v ? 1 : 0),
            yieldsData: true,
          },
        );
        found = call.value;
        dataSourceId = call.dataSourceId;
      } catch (error) {
        await this.release(ref, hold);
        const stop = await this.providerFailure(error, clear, key);
        if (stop) return this.stop(ref, 'find-email', 'PROVIDER_STOPPED');
        continue;
      }
      done += 1;
      if (!found) {
        await this.release(ref, hold);
        // ENR-01 AC2: nobody found; the contact cannot be enrolled until it has an address.
        await db.contact.updateMany({
          where: { id: c.id, workspaceId: ref.workspaceId, email: null },
          data: { emailStatus: 'NOT_FOUND', emailSearchRequestedAt: null },
        });
        continue;
      }
      let stored = false;
      try {
        stored = await this.storeFoundEmail(db, ref.workspaceId, c.id, found, dataSourceId);
      } catch (error) {
        await this.release(ref, hold);
        throw error;
      }
      if (stored) {
        if (hold) await this.credits.settle(ref.workspaceId, hold.reservationId);
        firstFound ??= c.id;
      } else {
        await this.release(ref, hold);
        await clear();
      }
    }
    if (firstFound) {
      // Auto-verify reacts to the new addresses (ENR-02 AC1).
      const event: ContactEmailSetEvent = {
        workspaceId: ref.workspaceId,
        contactId: firstFound,
        actorUserId: ref.actorUserId,
      };
      this.events.emit(CONTACT_EMAIL_SET, event);
    }
    return { done, more: await this.hasPending(db, ref.workspaceId, 'find-email'), stopped: null };
  }

  /**
   * A found address is stored only if it is a business address, not suppressed and not already
   * another contact's (then nothing is stored). Its provenance points at the finder's source.
   */
  private async storeFoundEmail(
    db: TenantClient,
    workspaceId: string,
    contactId: string,
    found: FoundEmail,
    dataSourceId: string | null,
  ): Promise<boolean> {
    const email = found.email.trim().toLowerCase();
    const emailNormalized = normalizeEmail(email);
    if (isWebmailDomain(email.slice(email.lastIndexOf('@') + 1))) return false;
    const hit = await this.suppression.check(workspaceId, { emails: [email] });
    if (hit.emails.has(email)) return false;
    try {
      return await db.$transaction(async (raw) => {
        const tx = raw as unknown as TenantClient;
        const taken = await tx.contact.findFirst({
          where: { workspaceId, emailNormalized, deletedAt: null, id: { not: contactId } },
          select: { id: true },
        });
        if (taken) return false;
        const { count } = await tx.contact.updateMany({
          where: { id: contactId, workspaceId, email: null, deletedAt: null },
          data: {
            email,
            emailNormalized,
            emailConfidence: found.confidence,
            emailStatus: 'UNVERIFIED',
            emailVerifiedAt: null,
            emailSearchRequestedAt: null,
            rowVersion: { increment: 1 },
          },
        });
        if (count === 0) return false;
        if (dataSourceId) {
          await replaceFieldProvenance(tx, workspaceId, dataSourceId, { contactId }, { email });
        }
        return true;
      });
    } catch (error) {
      // Another contact took the address meanwhile (unique index): nothing stored.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        return false;
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------- company enrichment (ENR-03)

  async enrichCompanies(
    ref: EnrichmentJobRef,
    keepAlive: () => Promise<void> = () => Promise.resolve(),
  ): Promise<EnrichmentRunResult> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const key = await this.dataProviders.forJob(db, ref.workspaceId);
    if (!key) return this.stop(ref, 'company', 'NO_DATA_PROVIDER');
    const pending = await db.company.findMany({
      where: { workspaceId: ref.workspaceId, enrichmentRequestedAt: { not: null } },
      select: {
        id: true,
        domain: true,
        status: true,
        deletedAt: true,
        industry: true,
        employeeRange: true,
        employeeCount: true,
        hqCountry: true,
        hqRegion: true,
        hqCity: true,
        description: true,
        foundedYear: true,
        technologies: true,
      },
      orderBy: [{ enrichmentRequestedAt: 'asc' }, { id: 'asc' }],
      take: BATCH,
    });
    // Suppressed since the request: never sent to the provider (CMP-01, Gate 2 F3).
    const suppressedDomains = (
      await this.suppression.check(ref.workspaceId, { domains: pending.map((c) => c.domain) })
    ).domains;
    let done = 0;
    for (const c of pending) {
      await keepAlive();
      const clear = () =>
        db.company.updateMany({
          where: { id: c.id, workspaceId: ref.workspaceId },
          data: { enrichmentRequestedAt: null },
        });
      if (
        c.deletedAt ||
        c.status !== 'ACTIVE' ||
        suppressedDomains.has(normalizeDomain(c.domain))
      ) {
        await clear();
        continue;
      }
      // On our key: hold 1 credit; charged only when a field was filled (ADR-0055).
      const hold = await this.hold(key, ref, 'COMPANY_ENRICHMENT', {
        idempotencyKey: companyEnrichmentCreditKey(c.id, this.now()),
        reference: { type: 'company', id: c.id },
      });
      if (hold === 'NO_CREDITS') return this.stop(ref, 'company', 'NO_CREDITS');
      let profile: CompanyProfile | null;
      let dataSourceId: string | null;
      try {
        const call = await this.caller.call(
          {
            ...this.keyContext(key, ref),
            entityType: 'company',
            entityId: c.id,
            provenance: { type: 'ENRICHMENT', lawfulBasis: 'LEGITIMATE_INTEREST' },
          },
          {
            name: 'company.enrich',
            run: (adapter, http) => {
              if (!adapter.companyEnrichment) throw new Error('The provider cannot enrich');
              return adapter.companyEnrichment.enrichCompany(http, c.domain);
            },
            units: (v) => (v ? 1 : 0),
            yieldsData: true,
          },
        );
        profile = call.value;
        dataSourceId = call.dataSourceId;
      } catch (error) {
        await this.release(ref, hold);
        const stop = await this.providerFailure(error, clear, key);
        if (stop) return this.stop(ref, 'company', 'PROVIDER_STOPPED');
        continue;
      }
      done += 1;
      const filled = profile ? fillBlanks(c, profile) : {};
      const now = this.now();
      try {
        await this.storeCompany(db, ref, c.id, filled, dataSourceId, now);
      } catch (error) {
        await this.release(ref, hold);
        throw error;
      }
      if (hold && Object.keys(filled).length > 0) {
        await this.credits.settle(ref.workspaceId, hold.reservationId);
      } else await this.release(ref, hold);
    }
    return { done, more: await this.hasPending(db, ref.workspaceId, 'company'), stopped: null };
  }

  /** Fills the blanks found and clears the marker, with field provenance, in one transaction. */
  private async storeCompany(
    db: TenantClient,
    ref: EnrichmentJobRef,
    companyId: string,
    filled: ReturnType<typeof fillBlanks>,
    dataSourceId: string | null,
    now: Date,
  ): Promise<void> {
    const changed = Object.keys(filled).length > 0;
    await db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      await tx.company.updateMany({
        where: { id: companyId, workspaceId: ref.workspaceId },
        data: {
          ...filled,
          enrichedAt: now,
          enrichmentRequestedAt: null,
          ...(changed ? { rowVersion: { increment: 1 } } : {}),
        },
      });
      if (changed && dataSourceId) {
        await replaceFieldProvenance(
          tx,
          ref.workspaceId,
          dataSourceId,
          { companyId },
          provenanceValues(filled),
          now,
        );
      }
    });
  }

  // ---------------------------------------------------------------- homepage facts (ENR-04)

  async research(
    ref: EnrichmentJobRef,
    options: { finalAttempt: boolean },
    keepAlive: () => Promise<void> = () => Promise.resolve(),
  ): Promise<EnrichmentRunResult> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const pending = await db.company.findMany({
      where: { workspaceId: ref.workspaceId, researchRequestedAt: { not: null } },
      select: { id: true },
      orderBy: [{ researchRequestedAt: 'asc' }, { id: 'asc' }],
      take: RESEARCH_BATCH,
    });
    let done = 0;
    for (const { id } of pending) {
      await keepAlive();
      const outcome = await this.researchOne(db, ref, id, options);
      if (outcome === 'NO_CREDITS') return this.stop(ref, 'research', 'NO_CREDITS');
      if (outcome === 'researched') done += 1;
    }
    return { done, more: await this.hasPending(db, ref.workspaceId, 'research'), stopped: null };
  }

  private async researchOne(
    db: TenantClient,
    ref: EnrichmentJobRef,
    companyId: string,
    options: { finalAttempt: boolean },
  ): Promise<'researched' | 'skipped' | 'NO_CREDITS'> {
    const workspaceId = ref.workspaceId;
    const now = this.now();
    const company = await db.company.findFirst({
      where: { id: companyId, workspaceId },
      select: {
        name: true,
        domain: true,
        websiteUrl: true,
        status: true,
        deletedAt: true,
        researchOutcome: true,
        researchedAt: true,
        _count: { select: { researchFacts: { where: { expiresAt: { gt: now } } } } },
      },
    });
    const finish = (data: Prisma.CompanyUpdateManyMutationInput) =>
      db.company.updateMany({
        where: { id: companyId, workspaceId },
        data: { ...data, researchRequestedAt: null },
      });
    if (!company || company.deletedAt || company.status !== 'ACTIVE') {
      await finish({});
      return 'skipped';
    }
    // A suppressed domain (CMP-01, ADR-0051) is never researched or charged.
    const hit = await this.suppression.check(workspaceId, { domains: [company.domain] });
    if (hit.domains.size > 0) {
      await finish({});
      return 'skipped';
    }
    // The 90-day cache (PRD §8.4): nothing is charged again.
    if (researchIsFresh({ ...company, unexpiredFacts: company._count.researchFacts }, now)) {
      await finish({});
      return 'skipped';
    }

    const reservation = await this.credits.reserve({
      workspaceId,
      action: 'RESEARCH',
      idempotencyKey: researchCreditKey(companyId, now),
      actorUserId: ref.actorUserId,
      reference: { type: 'company', id: companyId },
    });
    if (!reservation.ok) return 'NO_CREDITS';
    const release = () => this.credits.release(workspaceId, reservation.reservationId, 'FAILED');

    // 1. The home page only (SafeFetch, robots.txt respected).
    const start = company.websiteUrl ?? `https://${company.domain}/`;
    let page;
    try {
      page = await this.crawler.readHomepage(start, { workspaceId });
    } catch (error) {
      await release();
      const blocked = error instanceof CrawlError && error.code === 'SITE_BLOCKED';
      if (!(error instanceof CrawlError)) {
        this.logger.warn({ err: error, workspaceId, companyId }, 'Homepage read failed');
      }
      await finish({ researchOutcome: blocked ? 'BLOCKED' : 'UNREACHABLE', researchedAt: now });
      return 'researched';
    }

    // 2. research.extract through the pipeline (AIC checks, action gate).
    const vars: ResearchExtractVars = {
      company: { name: company.name.slice(0, 200), domain: company.domain },
      pages: [{ id: 'p1', url: page.url, title: page.title, text: page.text }],
    };
    const result = await this.pipeline.run({
      task: 'research.extract',
      context: vars,
      scope: {
        workspaceId,
        actorUserId: ref.actorUserId,
        entity: { type: 'company', id: companyId },
      },
      gate: researchActionGate(vars),
      idempotencyKey: `research_${companyId}_${now.toISOString().slice(0, 10)}`,
    });
    if (!result.ok || !result.output) {
      await release();
      const transient =
        result.status === 'PROVIDER_ERROR' ||
        result.status === 'TIMEOUT' ||
        (result.status === 'BUDGET_BLOCKED' && result.errorCode === 'RATE_LIMITED');
      if (transient && !options.finalAttempt) {
        throw new RetryableResearchError(result.errorCode ?? result.status);
      }
      await finish({ researchOutcome: 'BLOCKED', researchedAt: now });
      return 'researched';
    }
    const facts = result.effects.find((e) => e.type === 'research_facts.store')?.facts ?? [];

    // 3. Store (at most 3, expiring in 90 days); charged only when something was found.
    await db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      if (facts.length > 0) {
        await tx.researchFact.createMany({
          data: facts.map((f) => ({
            workspaceId,
            companyId,
            type: f.type,
            statement: f.statement,
            sourceUrl: f.sourceUrl,
            sourceTitle: page.title?.slice(0, 300) ?? null,
            retrievedAt: now,
            expiresAt: researchExpiry(now),
            confidence: new Prisma.Decimal(f.confidence.toFixed(2)),
            aiRunId: result.aiRunId,
          })),
        });
      }
      await tx.company.updateMany({
        where: { id: companyId, workspaceId },
        data: {
          researchOutcome: facts.length > 0 ? 'FOUND' : 'NONE',
          researchedAt: now,
          researchRequestedAt: null,
        },
      });
    });
    if (facts.length > 0) await this.credits.settle(workspaceId, reservation.reservationId);
    else await release();
    return 'researched';
  }

  // ---------------------------------------------------------------- shared

  /** The job gave up (retries exhausted): markers cleared, records stay as they are. */
  async giveUp(ref: EnrichmentJobRef, kind: 'find-email' | 'company' | 'research'): Promise<void> {
    await this.clearAll(ref.workspaceId, kind);
  }

  private async stop(
    ref: EnrichmentJobRef,
    kind: 'find-email' | 'company' | 'research',
    reason: NonNullable<EnrichmentRunResult['stopped']>,
  ): Promise<EnrichmentRunResult> {
    await this.clearAll(ref.workspaceId, kind);
    this.logger.warn({ workspaceId: ref.workspaceId, kind, reason }, 'Enrichment stopped');
    return { done: 0, more: false, stopped: reason };
  }

  /**
   * True when the job must stop (the customer's key or plan); a record-level failure clears that
   * record; an outage or rate limit is rethrown so the job retries with backoff.
   */
  private async providerFailure(
    error: unknown,
    clear: () => Promise<unknown>,
    key: DataProviderKey,
  ): Promise<boolean> {
    const kind = error instanceof ProviderError ? error.kind : null;
    if (kind && FATAL.has(kind)) {
      // Our own key refused or out of quota: an ops problem, not the customer's (ADR-0055).
      if (key.source === 'PLATFORM') this.logger.error({ kind }, 'enrichment.platform_key_failed');
      return true;
    }
    if (kind && RECORD_FAILURES.has(kind)) {
      await clear();
      return false;
    }
    throw error;
  }

  /** Who pays for a call: the workspace's own key, or ours (credits, ADR-0055). */
  private keyContext(
    key: DataProviderKey,
    ref: EnrichmentJobRef,
  ): Omit<ProviderCallContext, 'entityType' | 'entityId'> {
    return {
      workspaceId: ref.workspaceId,
      provider: key.provider,
      actorUserId: ref.actorUserId,
      ...(key.source === 'BYOK' ? { connectionId: key.connectionId } : { platform: true as const }),
    };
  }

  /**
   * On our key, holds 1 credit before the paid call (null on the workspace's own key: free).
   * `NO_CREDITS` stops the job, as research does.
   */
  private async hold(
    key: DataProviderKey,
    ref: EnrichmentJobRef,
    action: 'EMAIL_FINDER' | 'COMPANY_ENRICHMENT',
    request: { idempotencyKey: string; reference: { type: string; id: string } },
  ): Promise<CreditHold | null | 'NO_CREDITS'> {
    if (key.source === 'BYOK') return null;
    const held = await this.credits.reserve({
      workspaceId: ref.workspaceId,
      action,
      actorUserId: ref.actorUserId,
      ...request,
    });
    return held.ok ? { reservationId: held.reservationId } : 'NO_CREDITS';
  }

  private async release(ref: EnrichmentJobRef, hold: CreditHold | null): Promise<void> {
    if (hold) await this.credits.release(ref.workspaceId, hold.reservationId, 'FAILED');
  }

  private async hasPending(
    db: TenantClient,
    workspaceId: string,
    kind: 'find-email' | 'company' | 'research',
  ): Promise<boolean> {
    if (kind === 'find-email') {
      return (
        (await db.contact.count({
          where: { workspaceId, emailSearchRequestedAt: { not: null } },
        })) > 0
      );
    }
    const where =
      kind === 'company'
        ? { workspaceId, enrichmentRequestedAt: { not: null } }
        : { workspaceId, researchRequestedAt: { not: null } };
    return (await db.company.count({ where })) > 0;
  }

  private async clearAll(
    workspaceId: string,
    kind: 'find-email' | 'company' | 'research',
  ): Promise<void> {
    const db = createTenantClient(this.prisma, workspaceId);
    if (kind === 'find-email') {
      await db.contact.updateMany({
        where: { workspaceId, emailSearchRequestedAt: { not: null } },
        data: { emailSearchRequestedAt: null },
      });
    } else if (kind === 'company') {
      await db.company.updateMany({
        where: { workspaceId, enrichmentRequestedAt: { not: null } },
        data: { enrichmentRequestedAt: null },
      });
    } else {
      await db.company.updateMany({
        where: { workspaceId, researchRequestedAt: { not: null } },
        data: { researchRequestedAt: null },
      });
    }
  }
}
