import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Tier } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { LEADS_TOP_TIER, type LeadsTopTierEvent } from '../../../platform/events/domain-events.js';
import { createTenantClient, type TenantClient } from '../../../tenancy/tenant-client.js';
import { exclusionsOf, firmographicsOf } from '../../icp/index.js';
import {
  effectiveTier,
  enteredTopTier,
  SCORING_VERSION,
  type ScoringIcp,
  scoreLead,
  weightsOf,
} from '../domain/index.js';
import type { ScoringJobRef } from '../infrastructure/scoring-jobs.js';

/** Leads per batch; the job loops until nothing is pending (1,000 leads < 1 min, SCO-01 AC3). */
const BATCH = 500;
/** Batches per job run; the processor enqueues the next run when more are pending. */
const BATCHES_PER_RUN = 20;

export interface ScoringRunResult {
  scored: number;
  /** Leads whose score inputs changed (a new history row). */
  changed: number;
  more: boolean;
}

const leadSelect = {
  id: true,
  icpId: true,
  stage: true,
  tier: true,
  tierOverride: true,
  contact: {
    select: {
      title: true,
      seniority: true,
      department: true,
      email: true,
      emailStatus: true,
      linkedinUrl: true,
      country: true,
      company: {
        select: {
          id: true,
          domain: true,
          industry: true,
          subIndustry: true,
          employeeCount: true,
          employeeRange: true,
          revenueRange: true,
          hqCountry: true,
          technologies: true,
          keywords: true,
        },
      },
    },
  },
  scores: {
    select: { breakdown: true, scoringVersion: true },
    orderBy: { computedAt: 'desc' as const },
    take: 1,
  },
} satisfies Prisma.LeadSelect;
type LeadRow = Prisma.LeadGetPayload<{ select: typeof leadSelect }>;

/**
 * Lead ids waiting for a score: the marker is set (new lead, rescore), the lead was never scored,
 * or its contact or company changed after it was scored. Leads of deleted contacts are left out.
 */
function pendingSql(workspaceId: string, limit: number): Prisma.Sql {
  return Prisma.sql`
    SELECT l.id
      FROM leads l
      JOIN contacts c ON c.workspace_id = l.workspace_id AND c.id = l.contact_id
      LEFT JOIN companies co ON co.workspace_id = c.workspace_id AND co.id = c.company_id
     WHERE l.workspace_id = ${workspaceId}::uuid
       AND c.deleted_at IS NULL
       AND (l.score_requested_at IS NOT NULL OR l.scored_at IS NULL
            OR c.updated_at > l.scored_at OR co.updated_at > l.scored_at)
     ORDER BY l.score_requested_at ASC NULLS LAST, l.id
     LIMIT ${limit}`;
}

/**
 * Worker side of `score.lead` (PRD SCO-01, SCO-02; ADR-0052). Per batch: one read of the leads
 * with their contact, company and latest score, one read of their ICP versions, the pure scorer,
 * then one transaction that updates every lead (score, effective tier, persona segment) and adds
 * a `lead_scores` history row plus a SCORED activity only where the inputs changed (the input
 * hash), so re-running is idempotent. A change made while the batch ran keeps the lead pending.
 * Leads entering tier A or B emit `leads.top_tier` for automatic homepage research.
 */
@Injectable()
export class ScoringRunner {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
    @InjectPinoLogger(ScoringRunner.name) private readonly logger: PinoLogger,
  ) {}

  async run(
    ref: ScoringJobRef,
    keepAlive: () => Promise<void> = () => Promise.resolve(),
  ): Promise<ScoringRunResult> {
    const workspaceId = ref.workspaceId;
    const db = createTenantClient(this.prisma, workspaceId);
    // Leads of deleted contacts never score: drop their markers so nothing waits on them.
    await this.prisma.$executeRaw`
      UPDATE leads l SET score_requested_at = NULL
        FROM contacts c
       WHERE l.workspace_id = ${workspaceId}::uuid AND l.score_requested_at IS NOT NULL
         AND c.workspace_id = l.workspace_id AND c.id = l.contact_id AND c.deleted_at IS NOT NULL`;

    const result: ScoringRunResult = { scored: 0, changed: 0, more: false };
    for (let i = 0; i < BATCHES_PER_RUN; i += 1) {
      await keepAlive();
      const batch = await this.batch(db, workspaceId);
      result.scored += batch.scored;
      result.changed += batch.changed;
      if (batch.scored < BATCH) break;
    }
    result.more = (await this.prisma.$queryRaw<unknown[]>(pendingSql(workspaceId, 1))).length > 0;
    this.logger.info(
      { workspaceId, scored: result.scored, changed: result.changed, more: result.more },
      'Scoring run done',
    );
    return result;
  }

  private async batch(
    db: TenantClient,
    workspaceId: string,
  ): Promise<{ scored: number; changed: number }> {
    // Read time: a marker set or a record changed after this keeps the lead pending.
    const readAt = new Date();
    const ids = (
      await this.prisma.$queryRaw<Array<{ id: string }>>(pendingSql(workspaceId, BATCH))
    ).map((r) => r.id);
    if (ids.length === 0) return { scored: 0, changed: 0 };

    const leads = await db.lead.findMany({
      where: { workspaceId, id: { in: ids } },
      select: leadSelect,
    });
    const icps = await this.icps(db, workspaceId, [...new Set(leads.map((l) => l.icpId))]);

    const updates: Prisma.Sql[] = [];
    const history: Array<{
      lead: LeadRow;
      score: number;
      tier: Tier;
      breakdown: object;
      icpVersion: number;
    }> = [];
    const topTierCompanies = new Set<string>();
    for (const lead of leads) {
      const icp = icps.get(lead.icpId);
      if (!icp) continue;
      const c = lead.contact;
      const result = scoreLead(
        c.company
          ? {
              domain: c.company.domain,
              industry: c.company.industry,
              subIndustry: c.company.subIndustry,
              employeeCount: c.company.employeeCount,
              employeeRange: c.company.employeeRange,
              revenueRange: c.company.revenueRange,
              hqCountry: c.company.hqCountry,
              technologies: c.company.technologies,
              keywords: c.company.keywords,
            }
          : null,
        {
          title: c.title,
          seniority: c.seniority,
          department: c.department,
          emailStatus: c.emailStatus,
          hasEmail: !!c.email,
          linkedinUrl: c.linkedinUrl,
          country: c.country,
        },
        icp,
      );
      const tier = effectiveTier(result.tier, lead.tierOverride);
      updates.push(
        Prisma.sql`(${lead.id}::uuid, ${result.score}::smallint, ${tier}::lead_tier, ${result.segmentId}::uuid)`,
      );
      const latest = lead.scores[0];
      const latestHash = (latest?.breakdown as { inputHash?: unknown } | undefined)?.inputHash;
      if (latestHash !== result.breakdown.inputHash || latest?.scoringVersion !== SCORING_VERSION) {
        history.push({
          lead,
          score: result.score,
          tier: result.tier,
          breakdown: result.breakdown,
          icpVersion: icp.version,
        });
      }
      if (c.company && lead.stage !== 'DISQUALIFIED' && enteredTopTier(lead.tier, tier)) {
        topTierCompanies.add(c.company.id);
      }
    }

    if (updates.length > 0) {
      await db.$transaction(async (raw) => {
        const tx = raw as unknown as TenantClient;
        await tx.$executeRaw`
          UPDATE leads AS l
             SET score = v.score, tier = v.tier, segment_id = v.segment_id,
                 scored_at = ${readAt},
                 score_requested_at = CASE WHEN l.score_requested_at > ${readAt}
                                           THEN l.score_requested_at ELSE NULL END,
                 updated_at = now()
            FROM (VALUES ${Prisma.join(updates)}) AS v(id, score, tier, segment_id)
           WHERE l.workspace_id = ${workspaceId}::uuid AND l.id = v.id`;
        if (history.length > 0) {
          const rows = await tx.leadScore.createManyAndReturn({
            data: history.map((h) => ({
              workspaceId,
              leadId: h.lead.id,
              score: h.score,
              tier: h.tier,
              breakdown: h.breakdown,
              scoringVersion: SCORING_VERSION,
              icpVersion: h.icpVersion,
              computedAt: readAt,
            })),
            select: { id: true, leadId: true },
          });
          await tx.leadActivity.createMany({
            data: rows.map((r) => ({
              workspaceId,
              leadId: r.leadId,
              type: 'SCORED' as const,
              metadata: { leadScoreId: r.id },
              occurredAt: readAt,
            })),
          });
        }
      });
    }

    if (topTierCompanies.size > 0) {
      const event: LeadsTopTierEvent = { workspaceId, companyIds: [...topTierCompanies] };
      await this.events.emitAsync(LEADS_TOP_TIER, event);
    }
    return { scored: ids.length, changed: history.length };
  }

  /** The ICP versions of a batch, in scorer form (personas in priority order). */
  private async icps(
    db: TenantClient,
    workspaceId: string,
    icpIds: string[],
  ): Promise<Map<string, ScoringIcp>> {
    const rows = await db.icp.findMany({
      where: { workspaceId, id: { in: icpIds } },
      select: {
        id: true,
        version: true,
        firmographics: true,
        exclusions: true,
        scoringWeights: true,
        targetSegments: {
          orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
          select: {
            id: true,
            name: true,
            titleKeywords: true,
            seniorities: true,
            departments: true,
          },
        },
      },
    });
    return new Map(
      rows.map((r) => [
        r.id,
        {
          id: r.id,
          version: r.version,
          firmographics: firmographicsOf(r.firmographics),
          exclusions: exclusionsOf(r.exclusions),
          weights: weightsOf(r.scoringWeights),
          personas: r.targetSegments.map((s) => ({
            id: s.id,
            name: s.name,
            titleKeywords: s.titleKeywords.length ? s.titleKeywords : [s.name],
            seniorities: s.seniorities,
            departments: s.departments,
          })),
        },
      ]),
    );
  }
}
