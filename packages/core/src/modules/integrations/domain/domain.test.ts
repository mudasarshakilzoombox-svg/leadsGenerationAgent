import { describe, expect, it } from 'vitest';
import {
  backoffDelay,
  breakerState,
  classifyHttpStatus,
  countsTowardBreaker,
  DEFAULT_BACKOFF,
  DEFAULT_BREAKER,
  errorCodeOf,
  INTERACTIVE_BACKOFF,
  isRetryable,
  outcomeOf,
  parseRetryAfter,
  sanitizeProviderMessage,
  secretHint,
} from './index.js';

describe('classifyHttpStatus', () => {
  it.each([
    [200, null],
    [204, null],
    [401, 'AUTH'],
    [403, 'AUTH'],
    [404, 'BAD_REQUEST'],
    [422, 'BAD_REQUEST'],
    [408, 'TIMEOUT'],
    [429, 'RATE_LIMITED'],
    [500, 'UNAVAILABLE'],
    [503, 'UNAVAILABLE'],
  ] as const)('%i → %s', (status, kind) => {
    expect(classifyHttpStatus(status)).toBe(kind);
  });

  it('retries only transient failures', () => {
    expect(isRetryable('RATE_LIMITED')).toBe(true);
    expect(isRetryable('UNAVAILABLE')).toBe(true);
    expect(isRetryable('TIMEOUT')).toBe(true);
    for (const kind of ['AUTH', 'BAD_REQUEST', 'INVALID_RESPONSE', 'CIRCUIT_OPEN'] as const) {
      expect(isRetryable(kind)).toBe(false);
    }
  });

  it('never lets a bad key or bad request open the breaker for everyone', () => {
    expect(countsTowardBreaker('UNAVAILABLE')).toBe(true);
    expect(countsTowardBreaker('TIMEOUT')).toBe(true);
    for (const kind of ['AUTH', 'BAD_REQUEST', 'RATE_LIMITED', 'INVALID_RESPONSE'] as const) {
      expect(countsTowardBreaker(kind)).toBe(false);
    }
  });

  it('maps kinds to stored outcomes and codes', () => {
    expect(outcomeOf(null)).toBe('SUCCESS');
    expect(outcomeOf('AUTH')).toBe('AUTH_FAILED');
    expect(outcomeOf('UNAVAILABLE')).toBe('PROVIDER_ERROR');
    expect(outcomeOf('NOT_CONNECTED')).toBe('REJECTED');
    expect(errorCodeOf('AUTH')).toBe('PROVIDER_AUTH');
  });
});

describe('backoffDelay', () => {
  it('grows exponentially with full jitter, capped', () => {
    expect(backoffDelay(2, DEFAULT_BACKOFF, null, () => 1)).toBe(500);
    expect(backoffDelay(3, DEFAULT_BACKOFF, null, () => 1)).toBe(1_000);
    expect(backoffDelay(4, DEFAULT_BACKOFF, null, () => 1)).toBe(2_000);
    expect(backoffDelay(20, DEFAULT_BACKOFF, null, () => 1)).toBe(DEFAULT_BACKOFF.capMs);
    // Jitter never produces a zero-ms hammer.
    expect(backoffDelay(2, DEFAULT_BACKOFF, null, () => 0)).toBe(50);
    for (let i = 0; i < 50; i++) {
      const d = backoffDelay(3, DEFAULT_BACKOFF)!;
      expect(d).toBeGreaterThanOrEqual(50);
      expect(d).toBeLessThanOrEqual(1_000);
    }
  });

  it('honours Retry-After, and gives up when it is longer than the policy allows', () => {
    expect(backoffDelay(2, DEFAULT_BACKOFF, 3)).toBe(3_000);
    expect(backoffDelay(2, DEFAULT_BACKOFF, 21)).toBeNull();
    expect(backoffDelay(2, INTERACTIVE_BACKOFF, 1)).toBe(1_000);
    expect(backoffDelay(2, INTERACTIVE_BACKOFF, 3)).toBeNull();
  });

  it('parses Retry-After seconds and HTTP dates', () => {
    expect(parseRetryAfter('7')).toBe(7);
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter('soon')).toBeNull();
    const now = Date.parse('2026-12-01T10:00:00Z');
    expect(parseRetryAfter('Tue, 01 Dec 2026 10:00:30 GMT', now)).toBe(30);
    expect(parseRetryAfter('Tue, 01 Dec 2026 09:00:00 GMT', now)).toBe(0);
  });
});

describe('breakerState', () => {
  it('is closed below the threshold, open while the marker lives, then half-open', () => {
    expect(breakerState(0, -2)).toBe('closed');
    expect(breakerState(DEFAULT_BREAKER.threshold - 1, -2)).toBe('closed');
    expect(breakerState(DEFAULT_BREAKER.threshold, 30_000)).toBe('open');
    expect(breakerState(DEFAULT_BREAKER.threshold, -2)).toBe('half-open');
    expect(breakerState(DEFAULT_BREAKER.threshold + 3, -2)).toBe('half-open');
  });
});

describe('secrets', () => {
  it('shows only the last 4 characters', () => {
    expect(secretHint('  abcdef1234567890wxyz ')).toBe('wxyz');
  });

  it('removes the key and token-like runs from provider messages', () => {
    const key = 'abcd1234efgh5678';
    expect(sanitizeProviderMessage(`Invalid key ${key} supplied`, [key])).toBe(
      'Invalid key [redacted] supplied',
    );
    const token = 'x'.repeat(30);
    expect(sanitizeProviderMessage(`Bearer ${token} rejected`)).toBe('Bearer [redacted] rejected');
  });

  it('drops control characters, collapses whitespace and caps the length', () => {
    expect(sanitizeProviderMessage('line1\n\u0007line2\t end')).toBe('line1 line2 end');
    const long = 'word '.repeat(200);
    const out = sanitizeProviderMessage(long)!;
    expect(out.length).toBe(300);
    expect(out.endsWith('…')).toBe(true);
    expect(sanitizeProviderMessage('   ')).toBeNull();
    expect(sanitizeProviderMessage(null)).toBeNull();
  });
});
