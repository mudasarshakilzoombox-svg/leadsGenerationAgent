import { Injectable } from '@nestjs/common';
import {
  LEAD_STAGES,
  type LeadScoreCard,
  type ScoreReason,
  ScoreBreakdownSchema,
} from '@lga/contracts';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { MembersService } from '../../workspaces/index.js';

const cardSelect = {
  id: true,
  stage: true,
  tier: true,
  tierOverride: true,
  overrideReason: true,
  overriddenAt: true,
  overriddenByUserId: true,
  score: true,
  scoredAt: true,
  scoreRequestedAt: true,
  disqualifiedReason: true,
  createdAt: true,
  icp: { select: { id: true, name: true, version: true } },
  segment: { select: { name: true } },
  scores: {
    select: { score: true, tier: true, icpVersion: true, computedAt: true, breakdown: true },
    orderBy: { computedAt: 'desc' as const },
    take: 5,
  },
  activities: {
    where: { type: 'DISQUALIFIED' as const },
    select: { occurredAt: true },
    orderBy: { occurredAt: 'desc' as const },
    take: 1,
  },
} satisfies Prisma.LeadSelect;
type CardRow = Prisma.LeadGetPayload<{ select: typeof cardSelect }>;

/** The reasons of a stored breakdown, or [] for an older or malformed one. */
export function breakdownReasons(value: unknown): ScoreReason[] {
  const parsed = ScoreBreakdownSchema.safeParse(value);
  return parsed.success ? parsed.data.reasons : [];
}

/** Up to three reasons for a grid tooltip: what matched first, then what did not (SCO-02). */
export function topReasons(value: unknown): ScoreReason[] {
  const reasons = breakdownReasons(value);
  return [
    ...reasons.filter((r) => r.outcome === 'MATCH').slice(0, 2),
    ...reasons.filter((r) => r.outcome === 'MISS').slice(0, 1),
  ];
}

function toCard(row: CardRow, names: Map<string, string>): LeadScoreCard {
  const latest = row.scores[0];
  const parsed = latest ? ScoreBreakdownSchema.safeParse(latest.breakdown) : null;
  const disqualified = row.stage === 'DISQUALIFIED';
  return {
    id: row.id,
    icp: row.icp,
    stage: row.stage,
    tier: row.tier,
    computedTier: latest?.tier ?? null,
    score: row.score,
    scoredAt: row.scoredAt?.toISOString() ?? null,
    scoringPending: row.scoreRequestedAt !== null,
    breakdown: parsed?.success
      ? {
          fit: parsed.data.fit,
          persona: parsed.data.persona,
          dataQuality: parsed.data.dataQuality,
          weights: parsed.data.weights,
          reasons: parsed.data.reasons,
        }
      : null,
    persona: row.segment?.name ?? null,
    override: row.tierOverride
      ? {
          tier: row.tierOverride,
          reason: row.overrideReason,
          byName: row.overriddenByUserId ? (names.get(row.overriddenByUserId) ?? null) : null,
          at: row.overriddenAt?.toISOString() ?? null,
        }
      : null,
    disqualified: disqualified
      ? {
          reason: row.disqualifiedReason,
          at: row.activities[0]?.occurredAt.toISOString() ?? null,
        }
      : null,
    history: row.scores.map((s) => ({
      score: s.score,
      tier: s.tier,
      icpVersion: s.icpVersion,
      computedAt: s.computedAt.toISOString(),
    })),
  };
}

/** True for a stage value that may be restored after a disqualification. */
export function restorableStage(value: unknown): (typeof LEAD_STAGES)[number] | null {
  return typeof value === 'string' &&
    value !== 'DISQUALIFIED' &&
    (LEAD_STAGES as readonly string[]).includes(value)
    ? (value as (typeof LEAD_STAGES)[number])
    : null;
}

/**
 * Score cards for the contact detail (PRD SCO-02, SCO-03; ADR-0052): the breakdown with reasons,
 * the override with who set it, the disqualification and the last five scores.
 */
@Injectable()
export class LeadScoreCards {
  constructor(private readonly members: MembersService) {}

  async forLeads(access: WorkspaceAccess, leadIds: readonly string[]): Promise<LeadScoreCard[]> {
    if (leadIds.length === 0) return [];
    const rows = await access.db.lead.findMany({
      where: { workspaceId: access.workspaceId, id: { in: [...leadIds] } },
      select: cardSelect,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const names = await this.members.namesOf(
      access,
      rows.map((r) => r.overriddenByUserId).filter((id): id is string => id !== null),
    );
    return rows.map((r) => toCard(r, names));
  }

  async forLead(access: WorkspaceAccess, leadId: string): Promise<LeadScoreCard> {
    const [card] = await this.forLeads(access, [leadId]);
    return card!;
  }
}
