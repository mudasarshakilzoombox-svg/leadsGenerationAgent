// Calendar-day ranges and which days can be read from rollups (ADR-0068). Days are `YYYY-MM-DD`
// strings in the workspace time zone, so they compare as text.
import { localDate } from '@lga/shared';

const DAY_MS = 86_400_000;
const asUtc = (day: string) => Date.parse(`${day}T00:00:00.000Z`);

/** Calendar arithmetic on a day, free of time zones and daylight saving. */
export function addCalendarDays(day: string, n: number): string {
  return new Date(asUtc(day) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Every day from `from` to `to`, both included. */
export function eachDay(from: string, to: string): string[] {
  const days: string[] = [];
  for (let d = from; d <= to; d = addCalendarDays(d, 1)) days.push(d);
  return days;
}

export interface DayRange {
  /** First day, included. */
  from: string;
  /** Last day, included. */
  to: string;
}

/** Today and the `days - 1` days before it, and the same number of days before that. */
export function dayRanges(
  days: number,
  timezone: string,
  now: Date,
): { current: DayRange; previous: DayRange } {
  const to = localDate(now, timezone);
  const from = addCalendarDays(to, 1 - days);
  return {
    current: { from, to },
    previous: { from: addCalendarDays(from, -days), to: addCalendarDays(from, -1) },
  };
}

export interface RollupState {
  timezone: string | null;
  rolledThrough: Date | null;
  /** Days before this one were complete at the last rollup. */
  completeBefore: string | null;
  dirtyFrom: Date | null;
}

/**
 * The first day that must be counted from events. `null`: every day (there is no rollup, or its
 * days were cut in another time zone). `lateFrom` is the earliest event stored since the rollup.
 */
export function liveFrom(
  state: RollupState | null,
  timezone: string,
  lateFrom: Date | null,
): string | null {
  if (!state?.rolledThrough || !state.completeBefore || state.timezone !== timezone) return null;
  const days = [state.completeBefore];
  if (state.dirtyFrom) days.push(localDate(state.dirtyFrom, timezone));
  if (lateFrom) days.push(localDate(lateFrom, timezone));
  return days.reduce((a, b) => (a < b ? a : b));
}

/**
 * The same zone for PostgreSQL. `Intl` accepts offsets such as `+05:30`; PostgreSQL reads those
 * with the sign the other way round (POSIX), so it is flipped.
 */
export function postgresTimezone(timezone: string): string {
  const offset = /^([+-])(\d{2}):?(\d{2})?$/.exec(timezone);
  if (!offset) return timezone;
  return `${offset[1] === '+' ? '-' : '+'}${offset[2]}:${offset[3] ?? '00'}`;
}
