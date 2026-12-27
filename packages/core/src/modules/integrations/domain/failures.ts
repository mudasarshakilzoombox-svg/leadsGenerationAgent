// Pure classification of provider call failures (ADR-0044). No I/O.

/**
 * Why a provider call failed, as the wrapper sees it.
 * - `AUTH`: the credential was rejected (401/403). Never retried, never counts toward the breaker.
 * - `RATE_LIMITED`: 429 from the provider, or our own per-key limiter refused the call.
 * - `UNAVAILABLE`: 5xx or a network error. Retried, counts toward the breaker.
 * - `TIMEOUT`: no answer within the provider's timeout. Retried, counts toward the breaker.
 * - `BAD_REQUEST`: any other 4xx. Our request was wrong; never retried.
 * - `INVALID_RESPONSE`: the answer did not match the adapter's schema.
 * - `CIRCUIT_OPEN`: refused locally because the provider's breaker is open.
 * - `NOT_CONNECTED`: the connection has no usable credential (revoked or missing).
 * - `QUOTA_EXHAUSTED`: the customer's own provider plan is out of credits or searches. Never
 *   retried: only the customer can fix it (PRD §9 "out of provider credits").
 * - `PLAN_LIMITED`: the customer's provider plan does not include this call. Never retried.
 */
export type ProviderFailureKind =
  | 'AUTH'
  | 'RATE_LIMITED'
  | 'UNAVAILABLE'
  | 'TIMEOUT'
  | 'BAD_REQUEST'
  | 'INVALID_RESPONSE'
  | 'CIRCUIT_OPEN'
  | 'NOT_CONNECTED'
  | 'QUOTA_EXHAUSTED'
  | 'PLAN_LIMITED';

/** Map an HTTP status to a failure kind (`null` for success). */
export function classifyHttpStatus(status: number): ProviderFailureKind | null {
  if (status >= 200 && status < 300) return null;
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 408) return 'TIMEOUT';
  if (status >= 500) return 'UNAVAILABLE';
  return 'BAD_REQUEST';
}

/** Kinds worth another attempt. */
export function isRetryable(kind: ProviderFailureKind): boolean {
  return kind === 'RATE_LIMITED' || kind === 'UNAVAILABLE' || kind === 'TIMEOUT';
}

/**
 * Kinds that count toward the provider's circuit breaker. A customer's bad key or a bad request
 * says nothing about the provider's health, so one tenant can never open the breaker for all.
 */
export function countsTowardBreaker(kind: ProviderFailureKind): boolean {
  return kind === 'UNAVAILABLE' || kind === 'TIMEOUT';
}

/** `provider_calls.status` for an outcome. */
export type ProviderCallOutcome =
  | 'SUCCESS'
  | 'AUTH_FAILED'
  | 'RATE_LIMITED'
  | 'PROVIDER_ERROR'
  | 'TIMEOUT'
  | 'CIRCUIT_OPEN'
  | 'INVALID_RESPONSE'
  | 'REJECTED';

export function outcomeOf(kind: ProviderFailureKind | null): ProviderCallOutcome {
  switch (kind) {
    case null:
      return 'SUCCESS';
    case 'AUTH':
      return 'AUTH_FAILED';
    case 'RATE_LIMITED':
      return 'RATE_LIMITED';
    case 'UNAVAILABLE':
      return 'PROVIDER_ERROR';
    case 'TIMEOUT':
      return 'TIMEOUT';
    case 'CIRCUIT_OPEN':
      return 'CIRCUIT_OPEN';
    case 'INVALID_RESPONSE':
      return 'INVALID_RESPONSE';
    case 'BAD_REQUEST':
    case 'NOT_CONNECTED':
    case 'QUOTA_EXHAUSTED':
    case 'PLAN_LIMITED':
      return 'REJECTED';
  }
}

/** Stable error code stored in `provider_connections.last_error_code` / `provider_calls.error_code`. */
export function errorCodeOf(kind: ProviderFailureKind): string {
  return `PROVIDER_${kind}`;
}
