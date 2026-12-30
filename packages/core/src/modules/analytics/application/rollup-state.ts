import type { PrismaService } from '../../../database/prisma.service.js';
import type { RollupState } from '../domain/index.js';

type Db = Pick<PrismaService, '$queryRaw'>;

export interface StoredRollup {
  timezone: string;
  state: RollupState | null;
  /** The earliest event stored since the last rollup. */
  lateFrom: Date | null;
}

/** The workspace time zone, how far its rollups can be trusted, and what arrived since. */
export async function readRollupState(db: Db, workspaceId: string): Promise<StoredRollup> {
  const [row] = await db.$queryRaw<
    Array<{
      workspace_timezone: string;
      timezone: string | null;
      rolled_through: Date | null;
      complete_before: string | null;
      dirty_from: Date | null;
      late_from: Date | null;
    }>
  >`
    SELECT w.default_timezone AS workspace_timezone, s.timezone, s.rolled_through,
           s.complete_before::text, s.dirty_from,
           (SELECT min(e.occurred_at) FROM message_events e
             WHERE e.workspace_id = w.id AND e.created_at > s.rolled_through) AS late_from
    FROM workspaces w LEFT JOIN analytics_rollup_state s ON s.workspace_id = w.id
    WHERE w.id = ${workspaceId}::uuid`;
  if (!row) return { timezone: 'UTC', state: null, lateFrom: null };
  return {
    timezone: row.workspace_timezone,
    lateFrom: row.late_from,
    state: row.rolled_through
      ? {
          timezone: row.timezone,
          rolledThrough: row.rolled_through,
          completeBefore: row.complete_before,
          dirtyFrom: row.dirty_from,
        }
      : null,
  };
}
