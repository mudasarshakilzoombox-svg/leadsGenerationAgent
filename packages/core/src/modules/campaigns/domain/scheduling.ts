import type { SendWindow } from '@lga/contracts';
import { inSendWindow, nextWindowOpen } from './schedule.js';

// Send-slot math for the scheduler tick (SND-01, ADR-0060), pure. Caps are counted per UTC day
// (the mailbox limit and the trial's 25 a day are UTC days, 10-billing §3); the send window is
// the recipient's local time (CAM-06). `rand` returns [0, 1) so tests are deterministic.

const DAY_MS = 86_400_000;
/** Spread of first sends after a window opens or a new day starts, so mailboxes don't burst. */
export const WAKE_JITTER_MS = 20 * 60_000;
/** The tick picks up recipients due within this much of now. */
export const DUE_LOOKAHEAD_MS = 60_000;

export function startOfNextUtcDay(now: Date): Date {
  return new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS + DAY_MS);
}

export function jitter(maxMs: number, rand: () => number): number {
  return Math.floor(Math.max(0, Math.min(0.999_999, rand())) * maxMs);
}

/**
 * The mailbox's next slot: no earlier than now or the slot after its last reservation, and the
 * following slot `minInterval × [1, 2.5)` later (human-looking spacing, 07 §4).
 */
export function sendSlot(input: {
  now: Date;
  nextFreeSlotAt: Date | null;
  minIntervalSeconds: number;
  rand: () => number;
}): { slot: Date; nextFreeSlotAt: Date } {
  const base = Math.max(input.now.getTime(), input.nextFreeSlotAt?.getTime() ?? 0);
  const spacing = Math.max(1, input.minIntervalSeconds) * 1000 * (1 + 1.5 * clamp(input.rand()));
  return { slot: new Date(base), nextFreeSlotAt: new Date(base + Math.floor(spacing)) };
}

export type WaitReason = 'MAILBOX_CAP' | 'CAMPAIGN_CAP' | 'DAY_LIMIT' | 'OUTSIDE_WINDOW';

export type SendPlanDecision =
  | { kind: 'SCHEDULE'; slot: Date; nextFreeSlotAt: Date }
  | { kind: 'WAIT'; until: Date; reason: WaitReason };

export interface SendPlanInput {
  now: Date;
  window: SendWindow;
  timeZone: string;
  nextFreeSlotAt: Date | null;
  minIntervalSeconds: number;
  /** Sends still possible today (cap minus sent and scheduled); null = no such cap. */
  mailboxRoom: number;
  campaignRoom: number | null;
  /** The trial's 25 a day; null when not trialing. */
  dayRoom: number | null;
  rand: () => number;
}

/** Where one due recipient's next send goes: a slot today, or the time to look again. */
export function planSend(input: SendPlanInput): SendPlanDecision {
  const { now, window, timeZone, rand } = input;
  const tomorrow = () => new Date(startOfNextUtcDay(now).getTime() + jitter(WAKE_JITTER_MS, rand));
  if (input.mailboxRoom <= 0) return { kind: 'WAIT', until: tomorrow(), reason: 'MAILBOX_CAP' };
  if (input.campaignRoom !== null && input.campaignRoom <= 0) {
    return { kind: 'WAIT', until: tomorrow(), reason: 'CAMPAIGN_CAP' };
  }
  if (input.dayRoom !== null && input.dayRoom <= 0) {
    return { kind: 'WAIT', until: tomorrow(), reason: 'DAY_LIMIT' };
  }
  const waitForWindow = (from: Date): SendPlanDecision => ({
    kind: 'WAIT',
    until: new Date(
      nextWindowOpen(from, window, timeZone).getTime() + jitter(WAKE_JITTER_MS, rand),
    ),
    reason: 'OUTSIDE_WINDOW',
  });
  if (!inSendWindow(now, window, timeZone)) return waitForWindow(now);
  const { slot, nextFreeSlotAt } = sendSlot({
    now,
    nextFreeSlotAt: input.nextFreeSlotAt,
    minIntervalSeconds: input.minIntervalSeconds,
    rand,
  });
  // The mailbox is booked past the window's end: start again when the next window opens.
  if (!inSendWindow(slot, window, timeZone)) return waitForWindow(slot);
  return { kind: 'SCHEDULE', slot, nextFreeSlotAt };
}

/** Catch-all addresses may take at most 10% of a campaign's daily volume (SP-06). */
export function catchAllDailyCap(dailyVolume: number): number {
  return Math.max(1, Math.floor(Math.max(0, dailyVolume) * 0.1));
}

function clamp(x: number): number {
  return Math.max(0, Math.min(0.999_999, x));
}
