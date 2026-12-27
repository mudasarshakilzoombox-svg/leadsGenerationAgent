// Retry delays for provider calls (INTEGRATIONS.md §1.2): exponential backoff with full jitter,
// honouring the provider's Retry-After. Pure: the random source is injected.

export interface BackoffPolicy {
  /** Delay before the 2nd attempt, before jitter. */
  baseMs: number;
  /** Upper bound for a computed delay. */
  capMs: number;
  /** The longest Retry-After we are willing to wait; longer means give up (and let a job delay). */
  maxRetryAfterMs: number;
}

export const DEFAULT_BACKOFF: BackoffPolicy = {
  baseMs: 500,
  capMs: 8_000,
  maxRetryAfterMs: 20_000,
};

/** Interactive calls (a user waiting on a button) wait much less. */
export const INTERACTIVE_BACKOFF: BackoffPolicy = {
  baseMs: 250,
  capMs: 1_000,
  maxRetryAfterMs: 2_000,
};

/**
 * Delay in ms before attempt `nextAttempt` (2 = first retry), or `null` when the provider asked
 * us to wait longer than the policy allows.
 */
export function backoffDelay(
  nextAttempt: number,
  policy: BackoffPolicy,
  retryAfterSeconds: number | null = null,
  random: () => number = Math.random,
): number | null {
  if (retryAfterSeconds !== null && retryAfterSeconds > 0) {
    const ms = retryAfterSeconds * 1000;
    return ms > policy.maxRetryAfterMs ? null : ms;
  }
  const exp = Math.min(policy.capMs, policy.baseMs * 2 ** Math.max(0, nextAttempt - 2));
  // Full jitter: uniform in [0, exp], but never a zero-ms hammer.
  return Math.max(50, Math.floor(random() * exp));
}

/** Parse a Retry-After header (delta-seconds or an HTTP date) into whole seconds. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - now) / 1000));
}
