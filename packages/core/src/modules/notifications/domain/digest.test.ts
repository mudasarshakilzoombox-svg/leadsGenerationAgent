import { describe, expect, it } from 'vitest';
import { digestDue, digestTimezone } from './digest.js';

const due = (iso: string, tz: string, last: string | null = null) =>
  digestDue(new Date(iso), tz, last);

describe('daily digest (NOT-02 AC1)', () => {
  it('is due from 07:00 local time, also in half-hour zones', () => {
    expect(due('2026-06-01T01:29:00Z', 'Asia/Kolkata')).toBeNull();
    expect(due('2026-06-01T01:30:00Z', 'Asia/Kolkata')).toEqual({
      localDate: '2026-06-01',
      cutoff: new Date('2026-06-01T01:30:00Z'),
    });
    expect(due('2026-06-01T01:15:00Z', 'Asia/Kathmandu')?.localDate).toBe('2026-06-01');
    // +13: already the next day there.
    expect(due('2026-05-31T18:05:00Z', 'Pacific/Tongatapu')?.localDate).toBe('2026-06-01');
  });

  it('is skipped from noon on, and never sent twice on one day', () => {
    expect(due('2026-06-01T11:59:00Z', 'UTC')).not.toBeNull();
    expect(due('2026-06-01T12:00:00Z', 'UTC')).toBeNull();
    expect(due('2026-06-01T08:00:00Z', 'UTC', '2026-06-01')).toBeNull();
    expect(due('2026-06-01T08:00:00Z', 'UTC', '2026-05-31')).not.toBeNull();
    // Moved west after today's digest: no second one for an earlier date.
    expect(due('2026-06-01T08:00:00Z', 'UTC', '2026-06-02')).toBeNull();
  });

  it('keeps 07:00 as the cutoff on daylight-saving days', () => {
    expect(due('2026-03-29T06:10:00Z', 'Europe/Berlin')?.cutoff).toEqual(
      new Date('2026-03-29T05:00:00Z'),
    );
    expect(due('2026-10-25T06:10:00Z', 'Europe/Berlin')?.cutoff).toEqual(
      new Date('2026-10-25T06:00:00Z'),
    );
  });

  it('uses the time zone of the user, then the workspace, then UTC', () => {
    expect(digestTimezone('Asia/Tokyo', 'Europe/Paris')).toBe('Asia/Tokyo');
    expect(digestTimezone(null, 'Europe/Paris')).toBe('Europe/Paris');
    expect(digestTimezone('Nowhere/Else', null)).toBe('UTC');
  });
});
