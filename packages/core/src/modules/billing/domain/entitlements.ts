import { isPlanKey, type PlanLimits, PLANS } from '../../../platform/billing/plans.js';

// What a workspace may use (10-billing §3, ADR-0070): the plan, the seats and mailboxes bought
// with it, and unexpired custom limits (entitlements OVERRIDE). Pure, no I/O.

/** Every limit that is a number. `null` = unlimited. */
export const ENTITLEMENT_KEYS = [
  'seats',
  'businessProfiles',
  'mailboxes',
  'contactsStored',
  'activeCampaigns',
  'emailsPerMonth',
  'emailsTotal',
  'emailsPerDay',
] as const satisfies ReadonlyArray<keyof PlanLimits>;
export type EntitlementKey = (typeof ENTITLEMENT_KEYS)[number];

/** Limits counted from rows that exist now; the email limits count sends (EmailAllowance). */
export type CountedLimit = Exclude<
  EntitlementKey,
  'emailsPerMonth' | 'emailsTotal' | 'emailsPerDay'
>;

export type Entitlements = Record<EntitlementKey, number | null> & {
  autonomy: PlanLimits['autonomy'];
};

export interface LimitOverride {
  key: string;
  /** null = unlimited. */
  value: number | null;
  expiresAt: Date | null;
}

export interface EntitlementFacts {
  planKey: string;
  extraSeats: number;
  extraMailboxes: number;
  overrides: readonly LimitOverride[];
}

function current(o: LimitOverride, now: Date): boolean {
  return o.expiresAt === null || o.expiresAt > now;
}

/** An unknown plan allows nothing. A custom limit replaces the plan's value and its add-ons. */
export function effectiveLimits(facts: EntitlementFacts, now: Date): Entitlements {
  const plan = isPlanKey(facts.planKey) ? PLANS[facts.planKey].limits : null;
  const bought: Partial<Record<EntitlementKey, number>> = {
    seats: facts.extraSeats,
    mailboxes: facts.extraMailboxes,
  };
  const entries = ENTITLEMENT_KEYS.map((key): [EntitlementKey, number | null] => {
    const custom = facts.overrides.find((o) => o.key === key && current(o, now));
    if (custom) return [key, custom.value];
    if (!plan) return [key, 0];
    const included: number | null = plan[key];
    return [key, included === null ? null : included + (bought[key] ?? 0)];
  });
  return {
    ...(Object.fromEntries(entries) as Record<EntitlementKey, number | null>),
    autonomy: plan ? [...plan.autonomy] : [],
  };
}

/** When the limits change by themselves: the first custom limit to expire. */
export function nextExpiry(facts: EntitlementFacts, now: Date): Date | null {
  const times = facts.overrides.flatMap((o) =>
    o.expiresAt && o.expiresAt > now ? [o.expiresAt] : [],
  );
  return times.length ? new Date(Math.min(...times.map((t) => t.getTime()))) : null;
}

export interface LimitRoom {
  used: number;
  limit: number | null;
  /** How many more fit; never negative. Infinity when unlimited. */
  left: number;
}

export function roomFor(used: number, limit: number | null): LimitRoom {
  return { used, limit, left: limit === null ? Infinity : Math.max(0, limit - used) };
}
