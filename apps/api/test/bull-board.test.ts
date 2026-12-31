// The one rule for the console and Bull Board (ADR-0071): role × address × age of the two-step check.
import { describe, expect, it } from 'vitest';
import { platformAdminDecision } from '@lga/core';

const now = new Date('2027-01-04T12:00:00Z');
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);
const session = (platformRole: 'NONE' | 'SUPER_ADMIN', mfaVerifiedAt: Date | null) => ({
  user: { platformRole },
  mfaVerifiedAt,
});
const LIST = ['127.0.0.1', '203.0.113.0/24', '2001:db8::/32'];
const decide = (
  s: Parameters<typeof platformAdminDecision>[0],
  ip: string | undefined,
  list = LIST,
) => platformAdminDecision(s, ip, list, now);

describe('platform admin rule', () => {
  it.each([
    ['none', null, 'MFA_REQUIRED'],
    ['11 h 59 min', minutesAgo(719), 'ALLOWED'],
    ['12 h 1 min', minutesAgo(721), 'MFA_REQUIRED'],
  ] as const)('a Super Admin on an allowed address, check: %s', (_l, at, expected) => {
    for (const ip of ['127.0.0.1', '::ffff:127.0.0.1', '203.0.113.200', '2001:db8::7'])
      expect(decide(session('SUPER_ADMIN', at), ip)).toBe(expected);
  });

  it('denies everyone else before it says anything about a code', () => {
    const fresh = minutesAgo(1);
    expect(decide(session('NONE', fresh), '127.0.0.1')).toBe('DENIED');
    expect(decide(null, '127.0.0.1')).toBe('DENIED');
    expect(decide(session('SUPER_ADMIN', fresh), '198.51.100.9')).toBe('DENIED');
    expect(decide(session('SUPER_ADMIN', fresh), undefined)).toBe('DENIED');
    expect(decide(session('SUPER_ADMIN', null), '198.51.100.9')).toBe('DENIED');
  });

  it('an empty allowlist allows nobody', () => {
    expect(decide(session('SUPER_ADMIN', minutesAgo(1)), '127.0.0.1', [])).toBe('DENIED');
  });
});
