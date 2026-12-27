import { describe, expect, it } from 'vitest';
import { checkEmailAllowance, startOfUtcDay, usagePeriod } from './email-allowance.js';

describe('checkEmailAllowance (SP-11, SP-12)', () => {
  const trial = { perMonth: null, total: 100, perDay: 25 };
  const paid = { perMonth: 1_000, total: null, perDay: null };

  it('enforces the trial total before the daily limit', () => {
    expect(checkEmailAllowance(trial, { month: 0, total: 99, today: 24 })).toEqual({ ok: true });
    expect(checkEmailAllowance(trial, { month: 0, total: 100, today: 25 })).toEqual({
      ok: false,
      limit: 'TOTAL',
    });
    expect(checkEmailAllowance(trial, { month: 0, total: 30, today: 25 })).toEqual({
      ok: false,
      limit: 'DAY',
    });
  });

  it('enforces the monthly allowance of paid plans', () => {
    expect(checkEmailAllowance(paid, { month: 999, total: 5_000, today: 900 })).toEqual({
      ok: true,
    });
    expect(checkEmailAllowance(paid, { month: 1_000, total: 5_000, today: 0 })).toEqual({
      ok: false,
      limit: 'MONTH',
    });
  });

  it('treats null as unlimited (Super Admin overrides)', () => {
    expect(
      checkEmailAllowance(
        { perMonth: null, total: null, perDay: null },
        { month: 1e6, total: 1e7, today: 1e5 },
      ),
    ).toEqual({ ok: true });
  });

  it('uses UTC periods', () => {
    const t = new Date('2026-12-31T23:30:00-05:00');
    expect(usagePeriod(t)).toBe('2027-01');
    expect(startOfUtcDay(t).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});
