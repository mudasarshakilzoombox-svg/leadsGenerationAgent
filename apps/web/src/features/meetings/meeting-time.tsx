'use client';

import { type MeetingItem } from '@lga/contracts';
import { formatDate } from '@/lib/format';

/** "Mon, Jan 4, 3:00 PM GMT+1", in the time zone the meeting was made in. */
export function meetingWhen(m: Pick<MeetingItem, 'startsAt' | 'timezone'>): string {
  return formatDate(m.startsAt, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
    ...(m.timezone ? { timeZone: m.timezone } : {}),
  });
}
