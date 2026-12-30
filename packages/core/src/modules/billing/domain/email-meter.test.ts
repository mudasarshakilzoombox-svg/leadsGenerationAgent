import { describe, expect, it } from 'vitest';
import { emailMeter } from './email-meter.js';

const NOW = new Date('2026-12-30T12:00:00Z');

describe('emailMeter', () => {
  const usage = { month: 40, total: 90 };

  it('is the month on a paid plan, the total on a trial, and the month when unlimited', () => {
    expect(emailMeter({ perMonth: 3000, total: null }, usage, NOW)).toEqual({
      used: 40,
      limit: 3000,
      period: '2026-12',
    });
    expect(emailMeter({ perMonth: null, total: 100 }, usage, NOW)).toEqual({
      used: 90,
      limit: 100,
      period: 'total',
    });
    expect(emailMeter({ perMonth: null, total: null }, usage, NOW)).toMatchObject({
      used: 40,
      limit: null,
    });
  });

  it('is the limit closer to full when both are set', () => {
    expect(emailMeter({ perMonth: 50, total: 1000 }, usage, NOW).period).toBe('2026-12');
    expect(emailMeter({ perMonth: 1000, total: 100 }, usage, NOW).period).toBe('total');
  });
});
