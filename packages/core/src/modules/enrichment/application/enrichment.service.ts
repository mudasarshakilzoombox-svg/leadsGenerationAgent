import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  type CompanyFacts,
  type CreateFactRequest,
  type EnrichmentRequestResult,
  type EnrichmentSkipReason,
  RESEARCH_CACHE_DAYS,
} from '@lga/contracts';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { DomainError } from '../../../errors/domain-error.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { CreditsService } from '../../billing/index.js';
import { normalizeDomain, SuppressionChecker } from '../../compliance/index.js';
import { isProviderAvailable, providerDefinition } from '../../integrations/index.js';
import { ProspectsQueries } from '../../prospects/index.js';
import { ENRICHMENT_REQUEST_LIMIT } from '../../verification/index.js';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import {
  decideCompany,
  decideFindEmail,
  researchExpiry,
  researchIsFresh,
  type EnrichmentSkip,
} from '../domain/index.js';
import { type EnrichmentKind, EnrichmentJobs } from '../infrastructure/enrichment-jobs.js';

/** The BYOK data provider used for finding emails and company enrichment (Gate 1). */
export const DATA_PROVIDER = 'hunter';
const RESEARCH_MILLI = CreditsService.cost('RESEARCH');

type Skipped = EnrichmentRequestResult['skipped'];

/**
 * Enrichment requests (PRD ENR-01, ENR-03, ENR-04 basic; ADR-0050). Each request marks the
 * records and enqueues one job per workspace; the worker does the provider and AI calls.
 * - Find email (ENR-01) and company enrichment (ENR-03) use the customer's own Hunter key: 0
 *   credits.
 * - Homepage facts (ENR-04) cost 2 credits per company, reserved by the job, and are not charged
 *   again within 90 days.
 * Facts can be added (always with a source) or removed by hand (ENR-04 AC3).
 */
@Injectable()
export class EnrichmentService {
  constructor(
    private readonly jobs: EnrichmentJobs,
    private readonly credits: CreditsService,
    private readonly queries: ProspectsQueries,
    private readonly audit: AuditService,
    private readonly limiter: RateLimiter,
    private readonly suppression: SuppressionChecker,
    @Inject(APP_CONFIG) private readonly env: Pick<BaseServerEnv, 'INTEGRATIONS_MODE'>,
  ) {}

  /** POST /contacts/enrich and /contacts/:id/enrich: find missing emails (ENR-01). */
  async findEmails(
    access: WorkspaceAccess,
    contactIds: readonly string[],
    meta: RequestMeta,
  ): Promise<EnrichmentRequestResult> {
    await this.limiter.consume(ENRICHMENT_REQUEST_LIMIT, access.workspaceId);
    await this.assertDataProvider(access);
    const rows = await access.db.contact.findMany({
      where: { workspaceId: access.workspaceId, id: { in: [...contactIds] } },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        status: true,
        deletedAt: true,
        emailSearchRequestedAt: true,
        company: { select: { domain: true, deletedAt: true, status: true } },
      },
    });
    // A suppressed domain is never sent to the provider (CMP-01, Gate 2 F3).
    const hit = await this.suppression.check(access.workspaceId, {
      domains: rows.flatMap((r) => (r.company ? [r.company.domain] : [])),
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const skipped: Skipped = [];
    const queue: string[] = [];
    for (const id of contactIds) {
      const row = byId.get(id);
      const reason: EnrichmentSkipReason | null = !row
        ? 'NOT_FOUND'
        : (decideFindEmail({
            ...row,
            companyDomain: row.company && !row.company.deletedAt ? row.company.domain : null,
            companyStatus: row.company?.status ?? null,
          }) ??
          (row.company && hit.domains.has(normalizeDomain(row.company.domain))
            ? 'SUPPRESSED'
            : null));
      if (reason) skipped.push({ id, reason });
      else queue.push(id);
    }
    if (queue.length > 0) {
      await access.db.contact.updateMany({
        where: { workspaceId: access.workspaceId, id: { in: queue }, emailSearchRequestedAt: null },
        data: { emailSearchRequestedAt: new Date() },
      });
      await this.requested(access, 'contacts.email_search_requested', 'contact', queue, meta);
      await this.enqueue('find-email', access, meta);
    }
    return { queued: queue.length, alreadyFresh: 0, skipped };
  }

  /** POST /companies/enrich and /companies/:id/enrich: fill missing firmographics (ENR-03). */
  async enrichCompanies(
    access: WorkspaceAccess,
    companyIds: readonly string[],
    meta: RequestMeta,
  ): Promise<EnrichmentRequestResult> {
    await this.limiter.consume(ENRICHMENT_REQUEST_LIMIT, access.workspaceId);
    await this.assertDataProvider(access);
    const rows = await access.db.company.findMany({
      where: { workspaceId: access.workspaceId, id: { in: [...companyIds] } },
      select: {
        id: true,
        domain: true,
        status: true,
        deletedAt: true,
        enrichmentRequestedAt: true,
      },
    });
    // A suppressed domain is never sent to the provider (CMP-01, Gate 2 F3).
    const hit = await this.suppression.check(access.workspaceId, {
      domains: rows.map((r) => r.domain),
    });
    const { queue, skipped } = this.partition(
      companyIds,
      rows,
      (r) =>
        decideCompany({ ...r, requestedAt: r.enrichmentRequestedAt }) ??
        (hit.domains.has(normalizeDomain(r.domain)) ? 'SUPPRESSED' : null),
    );
    if (queue.length > 0) {
      await access.db.company.updateMany({
        where: { workspaceId: access.workspaceId, id: { in: queue }, enrichmentRequestedAt: null },
        data: { enrichmentRequestedAt: new Date() },
      });
      await this.requested(access, 'companies.enrichment_requested', 'company', queue, meta);
      await this.enqueue('company', access, meta);
    }
    return { queued: queue.length, alreadyFresh: 0, skipped };
  }

  /** POST /companies/research and /companies/:id/research: homepage facts (ENR-04, 2 credits). */
  async research(
    access: WorkspaceAccess,
    companyIds: readonly string[],
    meta: RequestMeta,
  ): Promise<EnrichmentRequestResult> {
    await this.limiter.consume(ENRICHMENT_REQUEST_LIMIT, access.workspaceId);
    const now = new Date();
    const rows = await access.db.company.findMany({
      where: { workspaceId: access.workspaceId, id: { in: [...companyIds] } },
      select: {
        id: true,
        domain: true,
        status: true,
        deletedAt: true,
        researchRequestedAt: true,
        researchOutcome: true,
        researchedAt: true,
        _count: { select: { researchFacts: { where: { expiresAt: { gt: now } } } } },
      },
    });
    // A suppressed domain is never researched or charged (CMP-01, ADR-0051).
    const hit = await this.suppression.check(access.workspaceId, {
      domains: rows.map((r) => r.domain),
    });
    let alreadyFresh = 0;
    const { queue, skipped } = this.partition(companyIds, rows, (r) => {
      const reason = decideCompany({ ...r, requestedAt: r.researchRequestedAt });
      if (reason) return reason;
      if (hit.domains.has(normalizeDomain(r.domain))) return 'SUPPRESSED';
      if (researchIsFresh({ ...r, unexpiredFacts: r._count.researchFacts }, now)) {
        alreadyFresh += 1;
        return 'FRESH';
      }
      return null;
    });
    if (queue.length > 0) {
      const balance = await this.credits.balance(access.workspaceId, now);
      if (balance.availableMillicredits < RESEARCH_MILLI) {
        throw new DomainError(
          'CREDITS_INSUFFICIENT',
          'Finding homepage facts uses 2 credits per company and not enough are available.',
          { extensions: { required: queue.length * 2, available: 0 } },
        );
      }
      await access.db.company.updateMany({
        where: { workspaceId: access.workspaceId, id: { in: queue }, researchRequestedAt: null },
        data: { researchRequestedAt: now },
      });
      await this.requested(access, 'companies.research_requested', 'company', queue, meta);
      await this.enqueue('research', access, meta);
    }
    return { queued: queue.length, alreadyFresh, skipped };
  }

  /** ENR-04 AC3: a fact added by hand, always with its source link. */
  async addFact(
    access: WorkspaceAccess,
    companyId: string,
    body: CreateFactRequest,
    meta: RequestMeta,
  ): Promise<CompanyFacts> {
    const company = await access.db.company.findFirst({
      where: { id: companyId, workspaceId: access.workspaceId, deletedAt: null },
      select: { id: true },
    });
    if (!company) throw new DomainError('NOT_FOUND', 'Company not found.');
    const now = new Date();
    const fact = await access.db.researchFact.create({
      data: {
        workspaceId: access.workspaceId,
        companyId,
        type: body.type,
        statement: body.statement,
        sourceUrl: body.sourceUrl,
        retrievedAt: now,
        expiresAt: researchExpiry(now, RESEARCH_CACHE_DAYS),
        createdByUserId: access.userId,
      },
      select: { id: true },
    });
    await this.audit.record(
      {
        action: 'research_fact.added',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'research_fact',
        targetId: fact.id,
        metadata: { companyId, type: body.type },
      },
      meta,
      access.db,
    );
    return this.queries.companyFacts(access, companyId);
  }

  /** ENR-04 AC3: remove a fact (found or added by hand); it is never used in an email again. */
  async removeFact(
    access: WorkspaceAccess,
    companyId: string,
    factId: string,
    meta: RequestMeta,
  ): Promise<CompanyFacts> {
    const { count } = await access.db.researchFact.deleteMany({
      where: { id: factId, companyId, workspaceId: access.workspaceId },
    });
    if (count === 0) throw new DomainError('NOT_FOUND', 'Fact not found.');
    await this.audit.record(
      {
        action: 'research_fact.removed',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'research_fact',
        targetId: factId,
        metadata: { companyId },
      },
      meta,
      access.db,
    );
    return this.queries.companyFacts(access, companyId);
  }

  /**
   * The workspace's Hunter key must be connected and healthy (BYOK, 0 credits). Same messages as
   * discovery (ADR-0047).
   */
  private async assertDataProvider(access: WorkspaceAccess): Promise<void> {
    const def = providerDefinition(DATA_PROVIDER)!;
    if (!isProviderAvailable(def, this.env.INTEGRATIONS_MODE)) {
      throw new DomainError('UNPROCESSABLE', `${def.name} enrichment is not available yet.`, {
        extensions: { reason: 'PROVIDER_UNAVAILABLE', provider: def.key },
      });
    }
    const row = await access.db.providerConnection.findFirst({
      where: { workspaceId: access.workspaceId, provider: DATA_PROVIDER, revokedAt: null },
      select: { status: true },
      orderBy: { createdAt: 'asc' },
    });
    if (!row) {
      throw new DomainError(
        'UNPROCESSABLE',
        `Connect your ${def.name} key on the Channels page to find emails and enrich companies.`,
        { extensions: { reason: 'NO_DATA_PROVIDER' } },
      );
    }
    if (row.status === 'ERROR') {
      throw new DomainError(
        'UNPROCESSABLE',
        `Your ${def.name} key needs attention. Fix it on the Channels page, then try again.`,
        { extensions: { reason: 'DATA_PROVIDER_ERROR', provider: def.key } },
      );
    }
  }

  private partition<R extends { id: string }>(
    ids: readonly string[],
    rows: R[],
    decide: (row: R) => EnrichmentSkip | 'FRESH' | null,
  ): { queue: string[]; skipped: Skipped } {
    const byId = new Map(rows.map((r) => [r.id, r]));
    const queue: string[] = [];
    const skipped: Skipped = [];
    for (const id of ids) {
      const row = byId.get(id);
      const decision = row ? decide(row) : 'NOT_FOUND';
      if (decision === null) queue.push(id);
      else if (decision !== 'FRESH') skipped.push({ id, reason: decision });
    }
    return { queue, skipped };
  }

  private async requested(
    access: WorkspaceAccess,
    action: string,
    targetType: string,
    ids: string[],
    meta: RequestMeta,
  ): Promise<void> {
    await this.audit.record(
      {
        action,
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType,
        metadata: { count: ids.length },
      },
      meta,
      access.db,
    );
  }

  private async enqueue(
    kind: EnrichmentKind,
    access: WorkspaceAccess,
    meta: RequestMeta,
  ): Promise<void> {
    await this.jobs.enqueue(kind, {
      workspaceId: access.workspaceId,
      actorUserId: access.userId,
      requestId: meta.requestId ?? randomUUID(),
    });
  }
}
