import type { UsageMeter } from './plan-usage.js';

/** When a limit counts as nearly used up, in percent (PRD §8.3; ADR-0070). */
export const USAGE_WARN_PERCENT = 80;
export type UsageLevel = 'ok' | 'high' | 'full';

/** `full` at the limit or above, `high` from the warning percentage. */
export function usageLevel(
  { used, limit }: UsageMeter,
  warnPercent: number = USAGE_WARN_PERCENT,
): UsageLevel {
  if (limit === null) return 'ok';
  if (used >= limit) return 'full';
  return used * 100 >= limit * warnPercent ? 'high' : 'ok';
}
