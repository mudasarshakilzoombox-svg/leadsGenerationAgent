/**
 * Wall-clock helpers, pure. Time zones use the platform's IANA database through `Intl`, so there
 * is no dependency.
 */
export type ZonedParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** ISO weekday: 1 = Monday … 7 = Sunday. */
  weekday: number;
};

export type LocalDateTime = Pick<ZonedParts, 'year' | 'month' | 'day' | 'hour' | 'minute'>;

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Wall-clock parts of an instant in a time zone. */
export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const parts: Record<string, string> = {};
  for (const p of formatter(timeZone).formatToParts(date)) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday: WEEKDAYS[parts.weekday ?? ''] ?? 1,
  };
}

const asUtc = (p: LocalDateTime) => Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);

/** The instant at a wall-clock time in a time zone (two passes settle DST offsets). */
export function zonedToUtc(local: LocalDateTime, timeZone: string): Date {
  const target = asUtc(local);
  let guess = target;
  for (let i = 0; i < 2; i++) guess += target - asUtc(zonedParts(new Date(guess), timeZone));
  return new Date(guess);
}

/** Like `zonedToUtc`, but null for a time that does not exist there (skipped by daylight saving). */
export function existingZonedToUtc(local: LocalDateTime, timeZone: string): Date | null {
  const at = zonedToUtc(local, timeZone);
  return asUtc(zonedParts(at, timeZone)) === asUtc(local) ? at : null;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** `YYYY-MM-DD` of an instant in a time zone. */
export function localDate(date: Date, timeZone: string): string {
  const p = zonedParts(date, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** `HH:MM` of an instant in a time zone. */
export function localTime(date: Date, timeZone: string): string {
  const p = zonedParts(date, timeZone);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}
