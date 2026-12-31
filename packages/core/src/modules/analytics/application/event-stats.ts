import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { addCalendarDays, type DayRange, liveFrom, postgresTimezone } from '../domain/index.js';
import { dayStart, EVENT_COUNTS, eventDay } from './event-sql.js';
import { readRollupState } from './rollup-state.js';

export interface DailyCounts {
  sent: number;
  failed: number;
  hardBounced: number;
  softBounced: number;
  rejected: number;
  replied: number;
  positive: number;
  unsubscribed: number;
  meetings: number;
}

/** Distinct people (enrollments) per outcome in a range: the numerators and base of the rates. */
export interface PeopleCounts {
  contacted: number;
  replied: number;
  positive: number;
}

export interface StatsScope {
  /** Only these campaigns; `null` for the whole workspace. */
  campaignIds?: readonly string[] | null;
}

export type StatsGroup = 'day' | 'campaign' | 'mailbox' | 'mailboxDay';
export type PeopleGroup = 'all' | 'campaign' | 'mailbox' | 'step';

export const NO_COUNTS: DailyCounts = {
  sent: 0,
  failed: 0,
  hardBounced: 0,
  softBounced: 0,
  rejected: 0,
  replied: 0,
  positive: 0,
  unsubscribed: 0,
  meetings: 0,
};
export const NO_PEOPLE: PeopleCounts = { contacted: 0, replied: 0, positive: 0 };

export function addCounts(a: DailyCounts, b: DailyCounts): DailyCounts {
  const sum = { ...a };
  for (const key of Object.keys(sum) as Array<keyof DailyCounts>) sum[key] += b[key];
  return sum;
}

type CountRow = Omit<DailyCounts, 'hardBounced' | 'softBounced'> & {
  hard_bounced: number;
  soft_bounced: number;
};

const toCounts = (r: CountRow): DailyCounts => ({
  sent: r.sent,
  failed: r.failed,
  hardBounced: r.hard_bounced,
  softBounced: r.soft_bounced,
  rejected: r.rejected,
  replied: r.replied,
  positive: r.positive,
  unsubscribed: r.unsubscribed,
  meetings: r.meetings,
});

const SUMS = Prisma.sql`sum(sent)::int AS sent, sum(failed)::int AS failed,
  sum(hard_bounced)::int AS hard_bounced, sum(soft_bounced)::int AS soft_bounced,
  sum(rejected)::int AS rejected, sum(replied)::int AS replied, sum(positive)::int AS positive,
  sum(unsubscribed)::int AS unsubscribed, sum(meetings)::int AS meetings`;
const COLUMNS = Prisma.sql`sent, failed, hard_bounced, soft_bounced, rejected, replied, positive, unsubscribed, meetings`;

/** Where the rollups of one workspace end, read once per page. */
export interface StatsWindow {
  workspaceId: string;
  timezone: string;
  /** First day counted from events; `null` counts every day from events. */
  liveFrom: string | null;
}

/**
 * Email figures for reports (11-analytics §4, ADR-0068). Counts come from the rollups for the days
 * that are known to be complete and straight from the events for the rest, so they always equal
 * the raw events. Distinct people cannot be added up across days and always come from events.
 * Every statement names the workspace.
 */
@Injectable()
export class EventStats {
  constructor(private readonly prisma: PrismaService) {}

  async window(workspaceId: string): Promise<StatsWindow> {
    const { state, timezone, lateFrom } = await readRollupState(this.prisma, workspaceId);
    return { workspaceId, timezone, liveFrom: liveFrom(state, timezone, lateFrom) };
  }

  /** Counts per group; the key is a day, an id, or `{mailbox}/{day}`. Empty groups are absent. */
  async counts(
    w: StatsWindow,
    range: DayRange,
    group: StatsGroup,
    scope: StatsScope = {},
  ): Promise<Map<string, DailyCounts>> {
    if (scope.campaignIds?.length === 0) return new Map();
    const tz = postgresTimezone(w.timezone);
    const byMailbox = group === 'mailbox' || group === 'mailboxDay';
    const live = w.liveFrom === null || w.liveFrom < range.from ? range.from : w.liveFrom;
    // Rollups have no campaign per mailbox, so a mailbox figure within campaigns is live.
    const start = byMailbox && scope.campaignIds ? range.from : live;
    const ws = Prisma.sql`workspace_id = ${w.workspaceId}::uuid`;
    const owner = byMailbox ? Prisma.sql`inbox_connection_id` : Prisma.sql`campaign_id`;
    const table = byMailbox ? Prisma.sql`mailbox_daily_stats` : Prisma.sql`campaign_daily_stats`;
    const campaigns = (alias: Prisma.Sql) =>
      scope.campaignIds
        ? Prisma.sql`AND ${alias}campaign_id = ANY(${[...scope.campaignIds]}::uuid[])`
        : Prisma.empty;
    const eventsBetween = (from: string, to: string, extra: Prisma.Sql) => Prisma.sql`
      SELECT e.${owner} AS owner, ${eventDay(tz)} AS date, ${EVENT_COUNTS}
      FROM message_events e
      WHERE e.${ws} AND e.occurred_at >= ${dayStart(from, tz)}
        AND e.occurred_at < ${dayStart(to, tz)} ${extra}
      GROUP BY 1, 2`;

    const parts: Prisma.Sql[] = [];
    const end = addCalendarDays(range.to, 1);
    if (start < end) {
      parts.push(
        eventsBetween(
          start,
          end,
          byMailbox
            ? Prisma.sql`AND e.inbox_connection_id IS NOT NULL ${campaigns(Prisma.sql`e.`)}`
            : campaigns(Prisma.sql`e.`),
        ),
      );
    }
    if (start > range.from) {
      const before = start < end ? start : end;
      parts.push(Prisma.sql`
        SELECT ${owner} AS owner, date, ${COLUMNS} FROM ${table}
        WHERE ${ws} AND date >= ${range.from}::date AND date < ${before}::date
          ${byMailbox ? Prisma.empty : campaigns(Prisma.empty)}`);
      // Events outside any campaign (a meeting logged from a contact) have no rollup row.
      if (group === 'day' && !scope.campaignIds) {
        parts.push(eventsBetween(range.from, before, Prisma.sql`AND e.campaign_id IS NULL`));
      }
    }
    const key =
      group === 'day'
        ? Prisma.sql`date::text`
        : group === 'mailboxDay'
          ? Prisma.sql`owner::text || '/' || date::text`
          : Prisma.sql`owner::text`;
    const rows = await this.prisma.$queryRaw<Array<CountRow & { key: string | null }>>`
      SELECT ${key} AS key, ${SUMS} FROM (${Prisma.join(parts, ' UNION ALL ')}) parts GROUP BY 1`;
    return new Map(rows.flatMap((r) => (r.key === null ? [] : [[r.key, toCounts(r)] as const])));
  }

  /** Distinct enrollments per group (`all` has one key, `all`). */
  async people(
    w: StatsWindow,
    range: DayRange,
    group: PeopleGroup,
    scope: StatsScope = {},
  ): Promise<Map<string, PeopleCounts>> {
    if (scope.campaignIds?.length === 0) return new Map();
    const tz = postgresTimezone(w.timezone);
    const key = {
      all: Prisma.sql`'all'`,
      campaign: Prisma.sql`e.campaign_id::text`,
      mailbox: Prisma.sql`e.inbox_connection_id::text`,
      step: Prisma.sql`e.step_id::text`,
    }[group];
    const rows = await this.prisma.$queryRaw<Array<PeopleCounts & { key: string | null }>>`
      SELECT key,
             count(*) FILTER (WHERE type = 'SENT')::int AS contacted,
             count(*) FILTER (WHERE type = 'REPLIED')::int AS replied,
             count(*) FILTER (WHERE type = 'POSITIVE_REPLY')::int AS positive
      FROM (
        SELECT DISTINCT ${key} AS key, e.type, e.recipient_id
        FROM message_events e
        WHERE e.workspace_id = ${w.workspaceId}::uuid
          AND e.occurred_at >= ${dayStart(range.from, tz)}
          AND e.occurred_at < ${dayStart(addCalendarDays(range.to, 1), tz)}
          AND e.type IN ('SENT', 'REPLIED', 'POSITIVE_REPLY') AND e.recipient_id IS NOT NULL
          ${scope.campaignIds ? Prisma.sql`AND e.campaign_id = ANY(${[...scope.campaignIds]}::uuid[])` : Prisma.empty}
      ) people
      GROUP BY 1`;
    return new Map(
      rows.flatMap(({ key: k, ...counts }) => (k === null ? [] : [[k, counts] as const])),
    );
  }

  /** Counts per step of some campaigns, from events: steps can be reordered, so none are stored. */
  async steps(
    w: StatsWindow,
    range: DayRange,
    campaignIds: readonly string[],
  ): Promise<Map<string, DailyCounts>> {
    if (campaignIds.length === 0) return new Map();
    const tz = postgresTimezone(w.timezone);
    const rows = await this.prisma.$queryRaw<Array<CountRow & { key: string | null }>>`
      SELECT e.step_id::text AS key, ${EVENT_COUNTS}
      FROM message_events e
      WHERE e.workspace_id = ${w.workspaceId}::uuid AND e.step_id IS NOT NULL
        AND e.campaign_id = ANY(${[...campaignIds]}::uuid[])
        AND e.occurred_at >= ${dayStart(range.from, tz)}
        AND e.occurred_at < ${dayStart(addCalendarDays(range.to, 1), tz)}
      GROUP BY 1`;
    return new Map(rows.flatMap((r) => (r.key === null ? [] : [[r.key, toCounts(r)] as const])));
  }

  /** Distinct contacts with a positive reply: over the range, and per day. */
  async hotLeads(
    w: StatsWindow,
    range: DayRange,
    scope: StatsScope = {},
  ): Promise<{ total: number; byDay: Map<string, number> }> {
    if (scope.campaignIds?.length === 0) return { total: 0, byDay: new Map() };
    const tz = postgresTimezone(w.timezone);
    const rows = await this.prisma.$queryRaw<Array<{ day: string | null; people: number }>>`
      SELECT ${eventDay(tz)}::text AS day,
             count(DISTINCT COALESCE(e.contact_id, e.recipient_id, e.id))::int AS people
      FROM message_events e
      WHERE e.workspace_id = ${w.workspaceId}::uuid AND e.type = 'POSITIVE_REPLY'
        AND e.occurred_at >= ${dayStart(range.from, tz)}
        AND e.occurred_at < ${dayStart(addCalendarDays(range.to, 1), tz)}
        ${scope.campaignIds ? Prisma.sql`AND e.campaign_id = ANY(${[...scope.campaignIds]}::uuid[])` : Prisma.empty}
      GROUP BY GROUPING SETS ((1), ())`;
    return {
      total: rows.find((r) => r.day === null)?.people ?? 0,
      byDay: new Map(rows.flatMap((r) => (r.day ? [[r.day, r.people] as const] : []))),
    };
  }

  /** Settled credits in thousandths, per workspace day and per action. */
  async credits(
    w: StatsWindow,
    range: DayRange,
  ): Promise<Array<{ day: string; action: string | null; millicredits: number }>> {
    const tz = postgresTimezone(w.timezone);
    return this.prisma.$queryRaw`
      SELECT (created_at AT TIME ZONE ${tz}::text)::date::text AS day, action::text AS action,
             sum(quantity)::float8 AS millicredits
      FROM usage_ledger
      WHERE workspace_id = ${w.workspaceId}::uuid AND metric = 'CREDITS' AND status = 'SETTLED'
        AND action IS DISTINCT FROM 'ADJUSTMENT_REMOVED'
        AND created_at >= ${dayStart(range.from, tz)}
        AND created_at < ${dayStart(addCalendarDays(range.to, 1), tz)}
      GROUP BY 1, 2`;
  }

  /** The instants a range covers, for queries on other tables. */
  async bounds(w: StatsWindow, range: DayRange): Promise<{ gte: Date; lt: Date }> {
    const tz = postgresTimezone(w.timezone);
    const [row] = await this.prisma.$queryRaw<[{ gte: Date; lt: Date }]>`
      SELECT ${dayStart(range.from, tz)} AS gte, ${dayStart(addCalendarDays(range.to, 1), tz)} AS lt`;
    return row;
  }
}
