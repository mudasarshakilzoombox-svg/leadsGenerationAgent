import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { LEADS_TOP_TIER, type LeadsTopTierEvent } from '../../../platform/events/domain-events.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import { parseWorkspaceSettings } from '../../../tenancy/workspace-settings.js';
import { AuditService } from '../../audit/index.js';
import { normalizeDomain, SuppressionChecker } from '../../compliance/index.js';
import { decideCompany, researchFreshSince, researchIsFresh } from '../domain/index.js';
import { EnrichmentJobs } from '../infrastructure/enrichment-jobs.js';

/** Companies marked per event (a large rescore emits several events). */
const MAX_COMPANIES = 500;

/**
 * Automatic homepage facts (PRD ENR-04 AC1, ADR-0050 §3, ADR-0052): when leads enter tier A or B,
 * their companies are queued for `research.company`, unless the workspace turned `autoResearch`
 * off. Skipped: deleted, excluded or already pending companies, suppressed domains, companies
 * with unexpired facts and companies researched in the last 90 days (whatever the outcome, so a
 * site that blocks us is not retried on every tier change). The job reserves 2 credits per
 * company and charges only when facts are found; it stops when credits run out.
 */
@Injectable()
export class AutoResearch {
  constructor(
    private readonly prisma: PrismaService,
    private readonly suppression: SuppressionChecker,
    private readonly jobs: EnrichmentJobs,
    private readonly audit: AuditService,
    @InjectPinoLogger(AutoResearch.name) private readonly logger: PinoLogger,
  ) {}

  @OnEvent(LEADS_TOP_TIER, { async: true, promisify: true, suppressErrors: true })
  async onTopTier(event: LeadsTopTierEvent): Promise<void> {
    try {
      await this.request(event.workspaceId, event.companyIds);
    } catch (error) {
      this.logger.error({ err: error, workspaceId: event.workspaceId }, 'Auto research failed');
    }
  }

  /** Marks and enqueues; returns how many companies were queued. */
  async request(workspaceId: string, companyIds: readonly string[]): Promise<number> {
    const ids = [...new Set(companyIds)].slice(0, MAX_COMPANIES);
    if (ids.length === 0) return 0;
    const ws = await this.prisma.workspace.findFirst({
      where: { id: workspaceId, deletedAt: null },
      select: { settings: true },
    });
    if (!ws || !parseWorkspaceSettings(ws.settings).autoResearch) return 0;

    const db = createTenantClient(this.prisma, workspaceId);
    const now = new Date();
    const rows = await db.company.findMany({
      where: { workspaceId, id: { in: ids } },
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
    const hit = await this.suppression.check(workspaceId, { domains: rows.map((r) => r.domain) });
    const queue = rows
      .filter((r) => !decideCompany({ ...r, requestedAt: r.researchRequestedAt }))
      .filter((r) => !hit.domains.has(normalizeDomain(r.domain)))
      .filter((r) => !researchIsFresh({ ...r, unexpiredFacts: r._count.researchFacts }, now))
      .filter((r) => !r.researchedAt || r.researchedAt <= researchFreshSince(now))
      .map((r) => r.id);
    if (queue.length === 0) return 0;

    const { count } = await db.company.updateMany({
      where: { workspaceId, id: { in: queue }, researchRequestedAt: null },
      data: { researchRequestedAt: now },
    });
    if (count > 0) {
      await this.audit.record(
        {
          action: 'companies.research_requested',
          workspaceId,
          targetType: 'company',
          metadata: { count, automatic: true },
        },
        { requestId: 'auto-research' },
        db,
      );
      await this.jobs.enqueue('research', {
        workspaceId,
        actorUserId: null,
        requestId: 'auto-research',
      });
    }
    this.logger.info({ workspaceId, queued: count }, 'Automatic homepage research queued');
    return count;
  }
}
