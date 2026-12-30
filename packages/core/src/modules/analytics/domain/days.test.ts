import { describe, expect, it } from 'vitest';
import {
  addCalendarDays,
  dayRanges,
  eachDay,
  liveFrom,
  postgresTimezone,
  type RollupState,
} from './days.js';

describe('day ranges', () => {
  it('covers whole workspace days, today included, with an equal previous period', () => {
    const now = new Date('2026-12-30T20:00:00Z');
    expect(dayRanges(7, 'UTC', now)).toEqual({
      current: { from: '2026-12-24', to: '2026-12-30' },
      previous: { from: '2026-12-17', to: '2026-12-23' },
    });
    // Already tomorrow in Karachi, still today in New York.
    expect(dayRanges(7, 'Asia/Karachi', now).current.to).toBe('2026-12-31');
    expect(dayRanges(7, 'America/New_York', now).current.to).toBe('2026-12-30');
    expect(dayRanges(7, 'Pacific/Apia', now).current.to).toBe('2026-12-31');
  });

  it('never skips or repeats a day when the clocks change', () => {
    // Europe/Berlin springs forward on 2026-03-29 and falls back on 2026-10-25.
    for (const now of ['2026-03-31T22:30:00Z', '2026-10-26T23:30:00Z']) {
      for (const days of [7, 30, 90]) {
        const { current, previous } = dayRanges(days, 'Europe/Berlin', new Date(now));
        expect(new Set(eachDay(current.from, current.to)).size).toBe(days);
        expect(eachDay(previous.from, previous.to)).toHaveLength(days);
        expect(addCalendarDays(previous.to, 1)).toBe(current.from);
      }
    }
  });
});

describe('liveFrom', () => {
  const state: RollupState = {
    timezone: 'Asia/Karachi',
    rolledThrough: new Date('2026-12-30T10:00:00Z'),
    completeBefore: '2026-12-30',
    dirtyFrom: null,
  };

  it('counts everything live without a usable rollup', () => {
    expect(liveFrom(null, 'UTC', null)).toBeNull();
    expect(liveFrom({ ...state, rolledThrough: null }, 'Asia/Karachi', null)).toBeNull();
    expect(liveFrom(state, 'UTC', null)).toBeNull();
  });

  it('starts at the first incomplete, changed or late day', () => {
    expect(liveFrom(state, 'Asia/Karachi', null)).toBe('2026-12-30');
    expect(liveFrom(state, 'Asia/Karachi', new Date('2026-12-30T12:00:00Z'))).toBe('2026-12-30');
    expect(liveFrom(state, 'Asia/Karachi', new Date('2026-12-20T20:00:00Z'))).toBe('2026-12-21');
    const dirty = { ...state, dirtyFrom: new Date('2026-12-01T00:00:00Z') };
    expect(liveFrom(dirty, 'Asia/Karachi', new Date('2026-12-20T20:00:00Z'))).toBe('2026-12-01');
  });
});

it('flips fixed offsets for PostgreSQL and leaves names alone', () => {
  expect(postgresTimezone('Europe/Berlin')).toBe('Europe/Berlin');
  expect(postgresTimezone('+05:30')).toBe('-05:30');
  expect(postgresTimezone('-03')).toBe('+03:00');
});
