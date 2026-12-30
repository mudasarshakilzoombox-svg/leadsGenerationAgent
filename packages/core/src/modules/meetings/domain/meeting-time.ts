import { existingZonedToUtc, localDate, localTime } from '@lga/shared';

/** Wall-clock input of the "Log meeting" dialog (PRD MTG-02). */
export interface MeetingTimeInput {
  date: string;
  time: string;
  timezone: string;
  durationMinutes: number;
}

export type MeetingTime =
  | { ok: true; startsAt: Date; endsAt: Date }
  | { ok: false; field: 'date' | 'time'; message: string };

const DAY_MS = 86_400_000;
const MAX_PAST_DAYS = 366;
const MAX_FUTURE_DAYS = 732;

/** The instant of a meeting, or which field is wrong. Past meetings are allowed. Pure. */
export function meetingTime(input: MeetingTimeInput, now: Date): MeetingTime {
  const [year, month, day] = input.date.split('-').map(Number) as [number, number, number];
  const [hour, minute] = input.time.split(':').map(Number) as [number, number];
  const startsAt = existingZonedToUtc({ year, month, day, hour, minute }, input.timezone);
  if (!startsAt) {
    return {
      ok: false,
      field: 'time',
      message: 'This time does not exist on that day: the clocks go forward. Choose another time.',
    };
  }
  const days = (startsAt.getTime() - now.getTime()) / DAY_MS;
  if (days < -MAX_PAST_DAYS || days > MAX_FUTURE_DAYS) {
    return {
      ok: false,
      field: 'date',
      message: 'Choose a date in the last year or the next two years.',
    };
  }
  return {
    ok: true,
    startsAt,
    endsAt: new Date(startsAt.getTime() + input.durationMinutes * 60_000),
  };
}

/**
 * An edit on top of the stored meeting: what is left out keeps its value on the clock, so a new
 * time zone alone moves the meeting to the same clock time there.
 */
export function editedMeetingTime(
  stored: { startsAt: Date; endsAt: Date; timezone: string },
  change: Partial<MeetingTimeInput>,
): MeetingTimeInput {
  return {
    date: change.date ?? localDate(stored.startsAt, stored.timezone),
    time: change.time ?? localTime(stored.startsAt, stored.timezone),
    timezone: change.timezone ?? stored.timezone,
    durationMinutes:
      change.durationMinutes ??
      Math.round((stored.endsAt.getTime() - stored.startsAt.getTime()) / 60_000),
  };
}
