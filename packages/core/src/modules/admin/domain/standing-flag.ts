/**
 * Automatic account-standing flag (SA-02, SECURITY.md §8, ADR-0062): a workspace with enough
 * recent volume and a hard-bounce or unsubscribe rate above the limit moves from GOOD to WARNING.
 * Pure: the reconciler collects the counts and applies the result.
 */
export const STANDING_FLAG = {
  /** Look-back window in days. */
  windowDays: 7,
  /** Fewer sends than this in the window are not judged (small numbers swing too much). */
  minSends: 50,
  /** Hard bounces / delivery attempts. */
  maxHardBounceRate: 0.05,
  /** Unsubscribes / contacts emailed. */
  maxUnsubscribeRate: 0.01,
} as const;

export interface StandingFlagInput {
  /** Delivery attempts in the window: sent messages plus hard-bounced ones. */
  sends: number;
  hardBounces: number;
  unsubscribes: number;
  /** Distinct contacts emailed in the window. */
  contacted: number;
}

export type StandingFlagReason = 'HARD_BOUNCE_RATE' | 'UNSUBSCRIBE_RATE';

/** Why the workspace should be flagged, or null. Bounces are checked first. */
export function standingFlag(input: StandingFlagInput): StandingFlagReason | null {
  if (input.sends < STANDING_FLAG.minSends) return null;
  if (input.hardBounces / input.sends > STANDING_FLAG.maxHardBounceRate) return 'HARD_BOUNCE_RATE';
  if (
    input.contacted > 0 &&
    input.unsubscribes / input.contacted > STANDING_FLAG.maxUnsubscribeRate
  ) {
    return 'UNSUBSCRIBE_RATE';
  }
  return null;
}

/** The text stored as `standing_reason` and shown to the Owner. Rates only, no personal data. */
export function standingFlagText(reason: StandingFlagReason, input: StandingFlagInput): string {
  const pct = (n: number, d: number) => `${((n / d) * 100).toFixed(1)}%`;
  return reason === 'HARD_BOUNCE_RATE'
    ? `Automatic check: ${pct(input.hardBounces, input.sends)} of the last ${input.sends} emails in ${STANDING_FLAG.windowDays} days hard-bounced (limit 5%).`
    : `Automatic check: ${pct(input.unsubscribes, input.contacted)} of the ${input.contacted} people emailed in ${STANDING_FLAG.windowDays} days unsubscribed (limit 1%).`;
}
