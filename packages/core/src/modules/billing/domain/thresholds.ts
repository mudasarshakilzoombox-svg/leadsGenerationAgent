import { MILLICREDITS_PER_CREDIT } from '../../../platform/billing/plans.js';

/**
 * Credit notice levels (PRD BIL-03 AC4, §8.3): `low` once 80% of the credits granted in the
 * unexpired grants are used or held, `empty` when less than one credit is left. Pure.
 */
export type CreditLevel = 'ok' | 'low' | 'empty';

export const LOW_CREDIT_USED_RATIO = 0.8;

export function creditLevel(input: {
  availableMillicredits: bigint;
  grantedMillicredits: bigint;
}): {
  level: CreditLevel;
  usedPercent: number;
} {
  const { availableMillicredits: available, grantedMillicredits: granted } = input;
  const usedPercent =
    granted > 0n ? Math.min(100, Math.max(0, Number(((granted - available) * 100n) / granted))) : 0;
  if (available < BigInt(MILLICREDITS_PER_CREDIT)) return { level: 'empty', usedPercent: 100 };
  return { level: usedPercent >= LOW_CREDIT_USED_RATIO * 100 ? 'low' : 'ok', usedPercent };
}

/** Millicredits as a credit number for APIs (1 credit = 1,000; 0.2 credits stays exact). */
export function toCredits(millicredits: bigint | number): number {
  return Number(millicredits) / MILLICREDITS_PER_CREDIT;
}
