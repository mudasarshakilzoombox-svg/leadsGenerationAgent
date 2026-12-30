import { Injectable } from '@nestjs/common';
import { localDate } from '@lga/shared';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { addCalendarDays, liveFrom, postgresTimezone } from '../domain/index.js';
import { dayStart, EVENT_COUNTS, eventDay } from './event-sql.js';
import { readRollupState } from './rollup-state.js';

const PAGE = 200;
/** The nightly pass rebuilds this many days before today, whatever the marks say. */
const NIGHTLY_DAYS = 3;
/** Workspaces compared with their raw events every night (11-analytics §6). */
const CHECK_SAMPLE = 20;
/**
 * An event is stored when its transaction commits but dated when it began, so events of the last
 * minutes before a rollup count as new again next time. Longer than any transaction may run.
 */
const OVERLAP_MINUTES = 10;

const COLUMNS = Prisma.sql`sent, failed, hard_bounced, soft_bounced, rejected, replied, positive, unsubscribed, meetings`;

/** `analytics.rollup` (ADR-0025, ADR-0068). System context: every statement names one workspace. */
@Injectable()
export class AnalyticsRollup {
  constructor(
    private readonly prisma: PrismaService,
    @InjectPinoLogger(AnalyticsRollup.name) private readonly logger: PinoLogger,
  ) {}

  /** Hourly: workspaces with new or removed events, or a new time zone. */
  async hourly(now = new Date()): Promise<{ workspaces: number; failed: number }> {
    return this.forEach(
      (after) => this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT w.id FROM workspaces w
        LEFT JOIN analytics_rollup_state s ON s.workspace_id = w.id
        WHERE w.deleted_at IS NULL AND w.id > ${after}::uuid
          AND (s.dirty_from IS NOT NULL
            OR (s.rolled_through IS NOT NULL AND s.timezone IS DISTINCT FROM w.default_timezone)
            OR EXISTS (SELECT 1 FROM message_events e WHERE e.workspace_id = w.id
                         AND e.created_at > COALESCE(s.rolled_through, '-infinity'::timestamptz)))
        ORDER BY w.id LIMIT ${PAGE}`,
      (id) => this.rollup(id, now),
    );
  }

  /** Nightly: the last 3 days of every workspace that sends, then the consistency check. */
  async nightly(
    now = new Date(),
  ): Promise<{ workspaces: number; failed: number; mismatches: number }> {
    const result = await this.forEach(
      (after) => this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT w.id FROM workspaces w
        WHERE w.deleted_at IS NULL AND w.id > ${after}::uuid
          AND EXISTS (SELECT 1 FROM message_events e WHERE e.workspace_id = w.id)
        ORDER BY w.id LIMIT ${PAGE}`,
      (id) => this.rollup(id, now, NIGHTLY_DAYS),
    );
    const sample = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT s.workspace_id AS id FROM analytics_rollup_state s
      JOIN workspaces w ON w.id = s.workspace_id AND w.deleted_at IS NULL
      WHERE s.rolled_through IS NOT NULL
      ORDER BY random() LIMIT ${CHECK_SAMPLE}`;
    let mismatches = 0;
    for (const { id } of sample) if (!(await this.check(id, now))) mismatches++;
    return { ...result, mismatches };
  }

  private async forEach(
    page: (after: string) => Promise<Array<{ id: string }>>,
    run: (id: string) => Promise<void>,
  ): Promise<{ workspaces: number; failed: number }> {
    let after = '00000000-0000-0000-0000-000000000000';
    let workspaces = 0;
    let failed = 0;
    for (;;) {
      const rows = await page(after);
      for (const { id } of rows) {
        try {
          await run(id);
          workspaces++;
        } catch (err) {
          // One workspace never stops the others; its pages count the days live meanwhile.
          failed++;
          this.logger.error({ workspaceId: id, err }, 'Analytics rollup failed');
        }
      }
      if (rows.length < PAGE) return { workspaces, failed };
      after = rows.at(-1)!.id;
    }
  }

  /**
   * Rebuilds one workspace from its first untrusted day (or `atLeastDays` before today) to now,
   * in one transaction: repeating it changes nothing. `full` rebuilds every day.
   */
  async rollup(
    workspaceId: string,
    now = new Date(),
    atLeastDays = 0,
    full = false,
  ): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`
          INSERT INTO analytics_rollup_state (workspace_id, updated_at)
          SELECT id, now() FROM workspaces WHERE id = ${workspaceId}::uuid AND deleted_at IS NULL
          ON CONFLICT (workspace_id) DO NOTHING`;
        // Removals wait here (AnalyticsInvalidation), so none is lost between read and write.
        const locked = await tx.$queryRaw<unknown[]>`
          SELECT 1 FROM analytics_rollup_state WHERE workspace_id = ${workspaceId}::uuid FOR UPDATE`;
        if (locked.length === 0) return;
        const [clock] = await tx.$queryRaw<[{ through: Date }]>`
          SELECT now() - make_interval(mins => ${OVERLAP_MINUTES}::int) AS through`;
        const { state, timezone, lateFrom } = await readRollupState(tx, workspaceId);
        const tz = postgresTimezone(timezone);
        const today = localDate(now, timezone);
        let from = full ? null : liveFrom(state, timezone, lateFrom);
        if (from !== null && atLeastDays > 0) {
          const nightly = addCalendarDays(today, -atLeastDays);
          if (nightly < from) from = nightly;
        }
        const statsFrom = from ? Prisma.sql`AND date >= ${from}::date` : Prisma.empty;
        const eventsFrom = from
          ? Prisma.sql`AND e.occurred_at >= ${dayStart(from, tz)}`
          : Prisma.empty;
        await tx.$executeRaw`
          DELETE FROM campaign_daily_stats WHERE workspace_id = ${workspaceId}::uuid ${statsFrom}`;
        await tx.$executeRaw`
          DELETE FROM mailbox_daily_stats WHERE workspace_id = ${workspaceId}::uuid ${statsFrom}`;
        await tx.$executeRaw`
          INSERT INTO campaign_daily_stats (workspace_id, campaign_id, date, ${COLUMNS})
          SELECT e.workspace_id, e.campaign_id, ${eventDay(tz)}, ${EVENT_COUNTS}
          FROM message_events e
          WHERE e.workspace_id = ${workspaceId}::uuid AND e.campaign_id IS NOT NULL ${eventsFrom}
          GROUP BY 1, 2, 3`;
        await tx.$executeRaw`
          INSERT INTO mailbox_daily_stats (workspace_id, inbox_connection_id, date, ${COLUMNS})
          SELECT e.workspace_id, e.inbox_connection_id, ${eventDay(tz)}, ${EVENT_COUNTS}
          FROM message_events e
          WHERE e.workspace_id = ${workspaceId}::uuid AND e.inbox_connection_id IS NOT NULL
            ${eventsFrom}
          GROUP BY 1, 2, 3`;
        await tx.$executeRaw`
          UPDATE analytics_rollup_state
          SET timezone = ${timezone}, rolled_through = ${clock.through},
              complete_before = ${today}::date, dirty_from = NULL, updated_at = now()
          WHERE workspace_id = ${workspaceId}::uuid`;
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
  }

  /** Compares yesterday's rollup with its events; a difference is reported and rebuilt. */
  async check(workspaceId: string, now = new Date()): Promise<boolean> {
    const { state, timezone, lateFrom } = await readRollupState(this.prisma, workspaceId);
    const yesterday = addCalendarDays(localDate(now, timezone), -1);
    const live = liveFrom(state, timezone, lateFrom);
    // Not trusted at the moment, so nothing reads it.
    if (live === null || yesterday >= live) return true;
    const tz = postgresTimezone(timezone);
    // One statement, so both sides see the same moment.
    const [row] = await this.prisma.$queryRaw<[{ same: boolean }]>`
      WITH raw AS (
        SELECT e.campaign_id, ${EVENT_COUNTS} FROM message_events e
        WHERE e.workspace_id = ${workspaceId}::uuid AND e.campaign_id IS NOT NULL
          AND e.occurred_at >= ${dayStart(yesterday, tz)}
          AND e.occurred_at < ${dayStart(addCalendarDays(yesterday, 1), tz)}
        GROUP BY 1
      ), rolled AS (
        SELECT campaign_id, ${COLUMNS} FROM campaign_daily_stats
        WHERE workspace_id = ${workspaceId}::uuid AND date = ${yesterday}::date
      )
      SELECT NOT EXISTS ((TABLE raw EXCEPT TABLE rolled) UNION ALL (TABLE rolled EXCEPT TABLE raw))
        AS same`;
    if (row.same) return true;
    this.logger.error({ workspaceId, date: yesterday }, 'Analytics rollup differs from events');
    await this.rollup(workspaceId, now, 0, true);
    return false;
  }
}
