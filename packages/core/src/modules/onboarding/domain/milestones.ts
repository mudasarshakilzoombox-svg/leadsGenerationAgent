import type { Milestone, MilestoneKey } from '@lga/contracts';

export interface MilestoneFacts {
  /** When each milestone was first reached in the workspace (null = not yet). */
  achieved: Partial<Record<MilestoneKey, Date | null>>;
  /** When the member joined the workspace. */
  joinedAt: Date;
  /** Milestones the member has already seen. */
  seen: ReadonlySet<MilestoneKey>;
}

/**
 * Milestones to celebrate for one member (PRD §9 "shown once", ADR-0043): reached, reached
 * while they were a member (no stale celebration for people who join later), and not yet seen.
 */
export function pendingMilestones(facts: MilestoneFacts): Milestone[] {
  const out: Milestone[] = [];
  for (const [key, at] of Object.entries(facts.achieved) as Array<[MilestoneKey, Date | null]>) {
    if (!at || facts.seen.has(key) || at.getTime() < facts.joinedAt.getTime()) continue;
    out.push({ key, achievedAt: at.toISOString() });
  }
  return out;
}
