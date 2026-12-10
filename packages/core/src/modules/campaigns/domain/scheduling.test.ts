import type { SendWindow } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import { addDays, inSendWindow, nextWindowOpen } from './schedule.js';
import {
  catchAllDailyCap,
  planSend,
  sendSlot,
  startOfNextUtcDay,
  WAKE_JITTER_MS,
} from './scheduling.js';

const WINDOW: SendWindow = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };
const zero = () => 0;
const half = () => 0.5;

function input(now: string, over: Partial<Parameters<typeof planSend>[0]> = {}) {
  return {
    now: new Date(now),
    window: WINDOW,
    timeZone: 'Europe/Berlin',
    nextFreeSlotAt: null,
    minIntervalSeconds: 120,
    mailboxRoom: 10,
    campaignRoom: null,
    dayRoom: null,
    rand: zero,
    ...over,
  };
}

describe('sendSlot', () => {
  it('starts now when the mailbox is free and spaces the next slot 1-2.5 × the interval', () => {
    const now = new Date('2026-12-10T10:00:00Z');
    const a = sendSlot({ now, nextFreeSlotAt: null, minIntervalSeconds: 120, rand: zero });
    expect(a.slot).toEqual(now);
    expect(a.nextFreeSlotAt.getTime() - now.getTime()).toBe(120_000);
    const b = sendSlot({
      now,
      nextFreeSlotAt: null,
      minIntervalSeconds: 120,
      rand: () => 0.999_999,
    });
    expect(b.nextFreeSlotAt.getTime() - now.getTime()).toBeLessThan(300_000);
    expect(b.nextFreeSlotAt.getTime() - now.getTime()).toBeGreaterThan(299_000);
  });

  it('queues behind the mailbox’s booked slot', () => {
    const now = new Date('2026-12-10T10:00:00Z');
    const booked = new Date('2026-12-10T10:07:00Z');
    expect(
      sendSlot({ now, nextFreeSlotAt: booked, minIntervalSeconds: 60, rand: half }).slot,
    ).toEqual(booked);
  });
});

describe('planSend', () => {
  it('schedules inside the recipient’s window', () => {
    // 10:00 UTC = 11:00 in Berlin on a Thursday.
    const d = planSend(input('2026-12-10T10:00:00Z'));
    expect(d).toMatchObject({ kind: 'SCHEDULE', slot: new Date('2026-12-10T10:00:00Z') });
  });

  it('waits for the window to open in the recipient’s time zone', () => {
    // 07:00 UTC is 08:00 in Berlin but 02:00 in New York.
    const berlin = planSend(input('2026-12-10T07:00:00Z'));
    expect(berlin).toMatchObject({
      kind: 'WAIT',
      reason: 'OUTSIDE_WINDOW',
      until: new Date('2026-12-10T08:00:00Z'),
    });
    const ny = planSend(input('2026-12-10T07:00:00Z', { timeZone: 'America/New_York' }));
    expect(ny).toMatchObject({ kind: 'WAIT', until: new Date('2026-12-10T14:00:00Z') });
  });

  it('skips the weekend', () => {
    // Friday 17:30 in Berlin → Monday 09:00.
    const d = planSend(input('2026-12-11T16:30:00Z'));
    expect(d).toMatchObject({ kind: 'WAIT', until: new Date('2026-12-14T08:00:00Z') });
  });

  it('waits for the next window when the mailbox is booked past today’s end', () => {
    const d = planSend(
      input('2026-12-10T15:00:00Z', { nextFreeSlotAt: new Date('2026-12-10T16:30:00Z') }),
    );
    expect(d).toMatchObject({
      kind: 'WAIT',
      reason: 'OUTSIDE_WINDOW',
      until: new Date('2026-12-11T08:00:00Z'),
    });
  });

  it('waits for the next UTC day when a cap is full, with bounded jitter', () => {
    for (const over of [{ mailboxRoom: 0 }, { campaignRoom: 0 }, { dayRoom: 0 }]) {
      const d = planSend(input('2026-12-10T10:00:00Z', { ...over, rand: half }));
      expect(d.kind).toBe('WAIT');
      if (d.kind === 'WAIT') {
        const offset = d.until.getTime() - new Date('2026-12-11T00:00:00Z').getTime();
        expect(offset).toBeGreaterThanOrEqual(0);
        expect(offset).toBeLessThan(WAKE_JITTER_MS);
      }
    }
    expect(planSend(input('2026-12-10T10:00:00Z', { mailboxRoom: 0 }))).toMatchObject({
      reason: 'MAILBOX_CAP',
    });
    expect(planSend(input('2026-12-10T10:00:00Z', { campaignRoom: 0 }))).toMatchObject({
      reason: 'CAMPAIGN_CAP',
    });
    expect(planSend(input('2026-12-10T10:00:00Z', { dayRoom: 0 }))).toMatchObject({
      reason: 'DAY_LIMIT',
    });
  });

  it('keeps the wall-clock window across DST changes', () => {
    // Europe/Berlin: summer time starts 2026-03-29 and ends 2026-10-25.
    expect(inSendWindow(new Date('2026-03-27T08:30:00Z'), WINDOW, 'Europe/Berlin')).toBe(true); // 09:30 CET
    expect(inSendWindow(new Date('2026-03-30T07:30:00Z'), WINDOW, 'Europe/Berlin')).toBe(true); // 09:30 CEST
    expect(inSendWindow(new Date('2026-03-30T06:30:00Z'), WINDOW, 'Europe/Berlin')).toBe(false); // 08:30 CEST
    expect(nextWindowOpen(new Date('2026-10-26T05:00:00Z'), WINDOW, 'Europe/Berlin')).toEqual(
      new Date('2026-10-26T08:00:00Z'),
    );
    // America/New_York: DST starts 2026-03-08.
    expect(nextWindowOpen(new Date('2026-03-09T10:00:00Z'), WINDOW, 'America/New_York')).toEqual(
      new Date('2026-03-09T13:00:00Z'),
    );
    // A follow-up 3 business days after a Thursday send lands on Tuesday, same wall-clock time.
    expect(addDays(new Date('2026-10-22T08:00:00Z'), 3, 'Europe/Berlin', true)).toEqual(
      new Date('2026-10-27T09:00:00Z'),
    );
  });
});

describe('scheduling helpers', () => {
  it('rolls over UTC days', () => {
    expect(startOfNextUtcDay(new Date('2026-12-31T23:59:59Z')).toISOString()).toBe(
      '2027-01-01T00:00:00.000Z',
    );
  });
  it('caps catch-all at 10% of the daily volume, at least one', () => {
    expect(catchAllDailyCap(100)).toBe(10);
    expect(catchAllDailyCap(25)).toBe(2);
    expect(catchAllDailyCap(5)).toBe(1);
    expect(catchAllDailyCap(0)).toBe(1);
  });
});
