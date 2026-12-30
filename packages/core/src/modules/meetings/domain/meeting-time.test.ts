import { describe, expect, it } from 'vitest';
import { editedMeetingTime, meetingTime } from './meeting-time.js';

const now = new Date('2026-03-01T12:00:00Z');
const at = (date: string, time: string, timezone: string, durationMinutes = 30) =>
  meetingTime({ date, time, timezone, durationMinutes }, now);

describe('meeting time (MTG-02)', () => {
  it('turns the clock time of the chosen zone into an instant', () => {
    expect(at('2026-03-10', '15:00', 'Europe/Berlin', 45)).toEqual({
      ok: true,
      startsAt: new Date('2026-03-10T14:00:00Z'),
      endsAt: new Date('2026-03-10T14:45:00Z'),
    });
    expect(at('2026-03-10', '09:30', 'Asia/Kathmandu')).toMatchObject({
      startsAt: new Date('2026-03-10T03:45:00Z'),
    });
  });

  it('refuses a time skipped by daylight saving and accepts one that happens twice', () => {
    expect(at('2026-03-29', '02:30', 'Europe/Berlin')).toMatchObject({ ok: false, field: 'time' });
    expect(at('2026-10-25', '02:30', 'Europe/Berlin')).toMatchObject({ ok: true });
  });

  it('allows past meetings and refuses far away years (typos)', () => {
    expect(at('2026-02-01', '10:00', 'UTC').ok).toBe(true);
    expect(at('2206-03-10', '10:00', 'UTC')).toMatchObject({ ok: false, field: 'date' });
    expect(at('2020-03-10', '10:00', 'UTC')).toMatchObject({ ok: false, field: 'date' });
  });

  it('keeps what an edit leaves out, on the clock', () => {
    const stored = {
      startsAt: new Date('2026-03-10T14:00:00Z'),
      endsAt: new Date('2026-03-10T14:45:00Z'),
      timezone: 'Europe/Berlin',
    };
    expect(editedMeetingTime(stored, { date: '2026-03-11' })).toEqual({
      date: '2026-03-11',
      time: '15:00',
      timezone: 'Europe/Berlin',
      durationMinutes: 45,
    });
    expect(editedMeetingTime(stored, { timezone: 'UTC' })).toMatchObject({
      time: '15:00',
      timezone: 'UTC',
    });
  });
});
