import { describe, expect, it } from 'vitest';
import { existingZonedToUtc, localDate, localTime } from './time.js';

const at = (s: string) => {
  const [y, mo, d, h, mi] = s.split(/\D/).map(Number) as [number, number, number, number, number];
  return { year: y, month: mo, day: d, hour: h, minute: mi };
};
const iso = (s: string, tz: string) => existingZonedToUtc(at(s), tz)?.toISOString() ?? null;

describe('wall-clock times', () => {
  it.each([
    ['2027-01-15 10:00', 'Europe/Berlin', '2027-01-15T09:00:00.000Z'],
    ['2027-07-15 10:00', 'Europe/Berlin', '2027-07-15T08:00:00.000Z'],
    ['2027-01-15 10:00', 'Asia/Kolkata', '2027-01-15T04:30:00.000Z'],
    ['2027-01-15 10:00', 'Asia/Kathmandu', '2027-01-15T04:15:00.000Z'],
    ['2027-01-15 01:00', 'Pacific/Tongatapu', '2027-01-14T12:00:00.000Z'],
    ['2027-01-15 23:30', 'America/New_York', '2027-01-16T04:30:00.000Z'],
  ])('%s in %s', (local, tz, utc) => expect(iso(local, tz)).toBe(utc));

  it('refuses a time skipped by daylight saving', () => {
    expect(iso('2027-03-28 02:30', 'Europe/Berlin')).toBeNull();
    expect(iso('2027-03-14 02:30', 'America/New_York')).toBeNull();
    expect(iso('2027-03-28 03:00', 'Europe/Berlin')).toBe('2027-03-28T01:00:00.000Z');
  });

  it('accepts a time that happens twice, and gives one of the two', () => {
    expect(['2027-10-31T00:30:00.000Z', '2027-10-31T01:30:00.000Z']).toContain(
      iso('2027-10-31 02:30', 'Europe/Berlin'),
    );
  });

  it('names the local day and time of an instant', () => {
    const now = new Date('2027-01-14T18:45:00Z');
    expect([localDate(now, 'Asia/Kolkata'), localTime(now, 'Asia/Kolkata')]).toEqual([
      '2027-01-15',
      '00:15',
    ]);
    expect(localDate(now, 'America/New_York')).toBe('2027-01-14');
  });
});
