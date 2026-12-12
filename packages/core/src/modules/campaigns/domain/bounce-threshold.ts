// Campaign auto-pause on hard bounces (PRD SND-06 AC2, owner decision 2026-12-11, ADR-0062).
// Pure.

export const BOUNCE_THRESHOLD = {
  /** The rolling window: the campaign's most recent sends. */
  window: 100,
  /** The rate is judged from this many sends in the window. */
  minSends: 20,
  /** "More than 3%". */
  maxRate: 0.03,
  /** This many hard bounces in the window pause the campaign at any volume. */
  maxBounces: 4,
} as const;

/**
 * Whether a campaign's recent sends bounce too much: hard bounces above 3% of its last (up to)
 * 100 sends once it has 20, or 4 hard bounces among them at any volume. `sends` counts every
 * delivery attempt in the window (sent, and rejected as a hard bounce); `hardBounces` is how many
 * of those hard-bounced.
 */
export function bounceThresholdExceeded(window: { sends: number; hardBounces: number }): boolean {
  const sends = Math.min(window.sends, BOUNCE_THRESHOLD.window);
  const bounces = Math.min(window.hardBounces, sends);
  if (bounces >= BOUNCE_THRESHOLD.maxBounces) return true;
  return sends >= BOUNCE_THRESHOLD.minSends && bounces / sends > BOUNCE_THRESHOLD.maxRate;
}
