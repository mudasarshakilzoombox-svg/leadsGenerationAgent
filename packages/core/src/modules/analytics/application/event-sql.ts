import { Prisma } from '../../../generated/prisma/client.js';

/**
 * What each count means, once, for rollups and live reads (11-analytics §3). An erasure empties
 * `metadata`, so hard, soft and rejected are read from it with the dedupe key as the fallback:
 * `bounce_{message}_soft`, and a rejected email is a hard bounce without a SENT event.
 */
const soft = Prisma.sql`(right(e.dedupe_key, 5) = '_soft' OR e.metadata->>'bounceType' IS NOT DISTINCT FROM 'SOFT')`;

const bounced = Prisma.sql`e.type = 'BOUNCED'`;

export const EVENT_COUNTS = Prisma.sql`
  count(*) FILTER (WHERE e.type = 'SENT')::int AS sent,
  count(*) FILTER (WHERE e.type = 'FAILED')::int AS failed,
  count(*) FILTER (WHERE ${bounced} AND NOT ${soft})::int AS hard_bounced,
  count(*) FILTER (WHERE ${bounced} AND ${soft})::int AS soft_bounced,
  count(*) FILTER (WHERE ${bounced} AND NOT ${soft} AND e.message_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM message_events s
    WHERE s.workspace_id = e.workspace_id AND s.dedupe_key = 'sent_' || e.message_id
  ))::int AS rejected,
  count(*) FILTER (WHERE e.type = 'REPLIED')::int AS replied,
  count(*) FILTER (WHERE e.type = 'POSITIVE_REPLY')::int AS positive,
  count(*) FILTER (WHERE e.type = 'UNSUBSCRIBED')::int AS unsubscribed,
  count(*) FILTER (WHERE e.type = 'MEETING_BOOKED')::int AS meetings`;

/** The instant a workspace day starts, in SQL. */
export const dayStart = (day: string, tz: string) =>
  Prisma.sql`(${day}::date::timestamp AT TIME ZONE ${tz}::text)`;

/** The workspace day of an event, in SQL. */
export const eventDay = (tz: string) => Prisma.sql`(e.occurred_at AT TIME ZONE ${tz}::text)::date`;
