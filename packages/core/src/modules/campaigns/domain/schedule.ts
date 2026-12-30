import { DEFAULT_SEND_WINDOW, SendWindowSchema, type SendWindow } from '@lga/contracts';
import { type ZonedParts, zonedParts, zonedToUtc } from '@lga/shared';

export { type ZonedParts, zonedParts, zonedToUtc };

/**
 * Schedule helpers for CAM-06 (ADR-0057), pure. Business days are Monday to Friday in the given
 * time zone (no holidays).
 */
function shiftDate(p: ZonedParts, days: number): ZonedParts {
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + days));
  const weekday = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
  return {
    ...p,
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday,
  };
}

/**
 * The instant `days` later at the same wall-clock time in `timeZone`. With `businessDaysOnly`
 * only Monday to Friday count, and a result on a weekend moves to the next Monday.
 */
export function addDays(
  date: Date,
  days: number,
  timeZone: string,
  businessDaysOnly: boolean,
): Date {
  let p = zonedParts(date, timeZone);
  if (!businessDaysOnly) return zonedToUtc(shiftDate(p, days), timeZone);
  let left = days;
  while (left > 0) {
    p = shiftDate(p, 1);
    if (p.weekday <= 5) left--;
  }
  while (p.weekday > 5) p = shiftDate(p, 1);
  return zonedToUtc(p, timeZone);
}

/** The stored `campaigns.send_window`, or the default when it is empty or malformed. */
export function sendWindowOf(stored: unknown, fallback: SendWindow = DEFAULT_SEND_WINDOW) {
  const parsed = SendWindowSchema.safeParse(stored);
  return parsed.success ? parsed.data : fallback;
}

const minutes = (clock: string) => {
  const [h, m] = clock.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

/** Whether an instant falls inside the send window in the recipient's time zone. */
export function inSendWindow(date: Date, window: SendWindow, timeZone: string): boolean {
  const p = zonedParts(date, timeZone);
  const now = p.hour * 60 + p.minute;
  return (
    window.days.includes(p.weekday) && now >= minutes(window.start) && now < minutes(window.end)
  );
}

/** The instant itself when inside the window, else the next window opening (at most 8 days on). */
export function nextWindowOpen(date: Date, window: SendWindow, timeZone: string): Date {
  if (inSendWindow(date, window, timeZone)) return date;
  const p = zonedParts(date, timeZone);
  const [h, m] = window.start.split(':').map(Number);
  for (let offset = 0; offset <= 7; offset++) {
    const day = shiftDate(p, offset);
    if (!window.days.includes(day.weekday)) continue;
    const open = zonedToUtc({ ...day, hour: h ?? 0, minute: m ?? 0 }, timeZone);
    if (open.getTime() > date.getTime()) return open;
  }
  // Unreachable with a valid window (at least one day); fall back to a week later.
  return new Date(date.getTime() + 7 * 86_400_000);
}

/**
 * The time zone a recipient's window is read in (CAM-06 AC1). RECIPIENT mode uses the contact's
 * time zone when known; otherwise, and in FIXED mode, the campaign's, then the workspace's.
 */
export function recipientTimezone(input: {
  mode: 'RECIPIENT' | 'FIXED';
  campaignTimezone: string | null;
  contactTimezone: string | null;
  workspaceTimezone: string;
}): string {
  if (input.mode === 'FIXED') return input.campaignTimezone ?? input.workspaceTimezone;
  return input.contactTimezone ?? input.campaignTimezone ?? input.workspaceTimezone;
}

/** Problems with the schedule that block a launch (shown in the wizard's review step). */
export type ScheduleProblem = 'FIXED_WITHOUT_TIMEZONE' | 'START_IN_PAST';

export function scheduleProblems(
  input: { timezoneMode: 'RECIPIENT' | 'FIXED'; timezone: string | null; startAt: Date | null },
  now: Date,
): ScheduleProblem[] {
  const out: ScheduleProblem[] = [];
  if (input.timezoneMode === 'FIXED' && !input.timezone) out.push('FIXED_WITHOUT_TIMEZONE');
  if (input.startAt && input.startAt.getTime() < now.getTime()) out.push('START_IN_PAST');
  return out;
}
