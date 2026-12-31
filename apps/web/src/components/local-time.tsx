'use client';

import { useHydrated } from '@/components/forms';
import { formatDate, formatRelative } from '@/lib/format';

type Iso = string | null | undefined;

/**
 * Dates in the reader's time zone, for text built as a string. The server does not know that
 * zone, so its first answer is in UTC and the browser replaces it once it runs. Never use
 * `suppressHydrationWarning` for this: it keeps the server's text on the screen. Outside a
 * sentence, use `<LocalTime>`.
 */
export function useLocalDates() {
  const zone = useHydrated() ? {} : { timeZone: 'UTC' };
  return {
    localDate: (iso: Iso) => formatDate(iso, { dateStyle: 'medium', ...zone }),
    localDateTime: (iso: Iso) =>
      formatDate(iso, { dateStyle: 'medium', timeStyle: 'short', ...zone }),
  };
}

/** A date (and time) in the reader's time zone. */
export function LocalTime({
  iso,
  time = false,
  className,
}: {
  iso: Iso;
  time?: boolean;
  className?: string;
}) {
  const { localDate, localDateTime } = useLocalDates();
  if (!iso) return '—';
  return (
    <time dateTime={iso} className={className}>
      {time ? localDateTime(iso) : localDate(iso)}
    </time>
  );
}

/** "3 days ago". The server's text may be a minute old, which is still right, so it may stay. */
export function RelativeTime({ iso }: { iso: Iso }) {
  if (!iso) return '—';
  return (
    <time dateTime={iso} suppressHydrationWarning>
      {formatRelative(iso)}
    </time>
  );
}
