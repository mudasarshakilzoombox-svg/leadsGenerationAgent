// Circuit breaker state as a pure function of what is stored in Valkey (ADR-0044).

export interface BreakerPolicy {
  /** Consecutive counted failures that open the breaker. */
  threshold: number;
  /** How long it stays open before one probe is allowed (half-open). */
  openMs: number;
  /** How long a half-open probe may take before another caller may probe. */
  probeMs: number;
}

export const DEFAULT_BREAKER: BreakerPolicy = { threshold: 5, openMs: 60_000, probeMs: 30_000 };

export type BreakerState = 'closed' | 'open' | 'half-open';

/**
 * - `openTtlMs > 0`: the open marker is still alive, so the breaker is open.
 * - `failures >= threshold` but the open marker has expired: half-open (one probe may pass).
 * - otherwise closed.
 */
export function breakerState(
  failures: number,
  openTtlMs: number,
  policy: BreakerPolicy = DEFAULT_BREAKER,
): BreakerState {
  if (openTtlMs > 0) return 'open';
  if (failures >= policy.threshold) return 'half-open';
  return 'closed';
}
