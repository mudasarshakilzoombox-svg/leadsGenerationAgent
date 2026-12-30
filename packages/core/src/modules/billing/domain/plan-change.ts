import {
  type OverLimit,
  type PlanChoice,
  PLAN_LIMIT_KEYS,
  type PlanLimitKey,
} from '@lga/contracts';
import { PLANS } from '../../../platform/billing/plans.js';

/** Effective limits of a plan with its add-ons; null = unlimited. */
export function limitsOf(choice: PlanChoice): Record<PlanLimitKey, number | null> {
  const l = PLANS[choice.planKey].limits;
  return {
    seats: l.seats + choice.extraSeats,
    mailboxes: l.mailboxes + choice.extraMailboxes,
    businessProfiles: l.businessProfiles,
    contactsStored: l.contactsStored,
    activeCampaigns: l.activeCampaigns,
  };
}

/** What must be reduced before the target plan fits (BIL-02 AC2). */
export function overLimits(target: PlanChoice, usage: Record<PlanLimitKey, number>): OverLimit[] {
  const limits = limitsOf(target);
  return PLAN_LIMIT_KEYS.flatMap((key) => {
    const limit = limits[key];
    return limit !== null && usage[key] > limit ? [{ key, used: usage[key], limit }] : [];
  });
}

export type ChangeTiming = 'NOW' | 'PERIOD_END' | 'SAME' | 'MIXED';

/**
 * When a change applies (BIL-02): more is paid and applied now, less waits for the period end.
 * MIXED asks for both at once (e.g. a seat more and a mailbox less): two separate changes.
 */
export function changeTiming(from: PlanChoice, to: PlanChoice): ChangeTiming {
  const rank = Math.sign(PLANS[to.planKey].sortOrder - PLANS[from.planKey].sortOrder);
  const interval = from.interval === to.interval ? 0 : to.interval === 'ANNUAL' ? 1 : -1;
  if (rank > 0) return interval < 0 ? 'MIXED' : 'NOW';
  if (rank < 0) return 'PERIOD_END';
  const steps = [
    interval,
    Math.sign(to.extraSeats - from.extraSeats),
    Math.sign(to.extraMailboxes - from.extraMailboxes),
  ];
  const up = steps.some((s) => s > 0);
  const down = steps.some((s) => s < 0);
  if (up && down) return 'MIXED';
  return up ? 'NOW' : down ? 'PERIOD_END' : 'SAME';
}

/** A quoted price is good for this long. */
export const QUOTE_TTL_SECONDS = 15 * 60;

export function quoteIsFresh(pricedAt: number, now: Date): boolean {
  const age = Math.floor(now.getTime() / 1000) - pricedAt;
  return age >= -60 && age <= QUOTE_TTL_SECONDS;
}
