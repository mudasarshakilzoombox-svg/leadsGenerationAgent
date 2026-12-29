import { localDate, zonedParts, zonedToUtc } from '@lga/shared';

/**
 * When the daily digest is due (PRD NOT-02 AC1, ADR-0067), pure. It goes out from 07:00 in the
 * member's own time zone. After noon the day is skipped: a digest that late, after an outage,
 * helps nobody.
 */
export const DIGEST_HOUR = 7;
export const DIGEST_LAST_HOUR = 12;

export interface DigestDay {
  /** `YYYY-MM-DD` in the member's time zone: one digest per local day. */
  localDate: string;
  /** 07:00 that day. Only what was open by then is in the digest. */
  cutoff: Date;
}

/** Today's digest, or null when it is not due now or was sent already. */
export function digestDue(
  now: Date,
  timeZone: string,
  lastSentOn: string | null,
): DigestDay | null {
  const p = zonedParts(now, timeZone);
  if (p.hour < DIGEST_HOUR || p.hour >= DIGEST_LAST_HOUR) return null;
  const today = localDate(now, timeZone);
  // `>=` also covers a member who moved west: their earlier local date never repeats.
  if (lastSentOn !== null && lastSentOn >= today) return null;
  return {
    localDate: today,
    cutoff: zonedToUtc({ ...p, hour: DIGEST_HOUR, minute: 0 }, timeZone),
  };
}

/** The member's time zone, else the workspace's, else UTC. An unknown name counts as not set. */
export function digestTimezone(user: string | null, workspace: string | null): string {
  for (const tz of [user, workspace]) {
    if (!tz) continue;
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return tz;
    } catch {
      // Not in this platform's time zone database.
    }
  }
  return 'UTC';
}
