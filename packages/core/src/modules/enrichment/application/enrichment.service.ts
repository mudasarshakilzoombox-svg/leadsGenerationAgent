import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  type AuditAction,
  type CompanyFacts,
  type CreateFactRequest,
  type EnrichmentRequestResult,
  type EnrichmentSkipReason,
  RESEARCH_CACHE_DAYS,
} from '@lga/contracts';
import { DomainError } from '../../../errors/domain-error.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { CreditsService } from '../../billing/index.js';
import { normalizeDomain, SuppressionChecker } from '../../compliance/index.js';
import { DataProviderAccess } from '../../integrations/index.js';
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

/** The data provider used for finding emails and company enrichment (Gate 1, ADR-0055). */
export const DATA_PROVIDER = 'hunter';
const RESEARCH_MILLI = CreditsService.cost('RESEARCH');

type Skipped = EnrichmentRequestResult['skipped'];

/**
 * Enrichment requests (PRD ENR-01, ENR-03, ENR-04 basic; ADR-0050). Each request marks the
 * records and enqueues one job per workspace; the worker does the provider and AI calls.
 * - Find email (ENR-01) and company enrichment (ENR-03) use the customer's own Hunter key (0
 *   credits), or ours when none is connected (ADR-0055): 1 credit per email found, 1 per company
 *   with fields filled, charged by the job.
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
    private readonly dataProviders: DataProviderAccess,
  ) {}

  /** POST /contacts/enrich and /contacts/:id/enrich: find missing emails (ENR-01). */
  async findEmails(
    access: WorkspaceAccess,
    contactIds: readonly string[],
    meta: RequestMeta,
  ): Promise<EnrichmentRequestResult> {
    await this.limiter.consume(ENRICHMENT_REQUEST_LIMIT, access.workspaceId);
    await this.assertDataProvider(access, 'Finding an email');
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
    await this.assertDataProvider(access, 'Enriching a company');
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
   * A usable key (ADR-0055): the workspace's own Hunter key when connected and healthy, else ours
   * when this server has one; then, on ours, at least 1 credit must be available (PRD §9).
   */
  private async assertDataProvider(access: WorkspaceAccess, what: string): Promise<void> {
    const key = await this.dataProviders.resolve(access.db, access.workspaceId, 'enrichment');
    if (key.source !== 'PLATFORM') return;
    const balance = await this.credits.balance(access.workspaceId);
    if (balance.availableMillicredits < CreditsService.cost('EMAIL_FINDER')) {
      throw new DomainError(
        'CREDITS_INSUFFICIENT',
        `${what} uses 1 credit when something is found, and none are available.`,
        { extensions: { required: 1, available: 0 } },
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
    action: AuditAction,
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
