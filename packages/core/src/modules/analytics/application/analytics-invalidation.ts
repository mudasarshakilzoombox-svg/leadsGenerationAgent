import { Injectable } from '@nestjs/common';
import type { TenantTx } from '../../../tenancy/tenant-client.js';

/**
 * Marks rolled-up days as changed when an event is removed (ADR-0068). Added events need no mark:
 * a rollup finds them by when they were stored.
 */
@Injectable()
export class AnalyticsInvalidation {
  /**
   * Call in the transaction that removes the events. It takes the row lock a rollup also takes,
   * so a rollup either sees the removal or leaves the mark for the next one. The row is created
   * when missing, because a first rollup may be running.
   */
  async eventsRemoved(
    tx: Pick<TenantTx, '$executeRaw'>,
    workspaceId: string,
    occurredAt: readonly Date[],
  ): Promise<void> {
    if (occurredAt.length === 0) return;
    const from = new Date(Math.min(...occurredAt.map((d) => d.getTime())));
    await tx.$executeRaw`
      INSERT INTO analytics_rollup_state (workspace_id, dirty_from, updated_at)
      VALUES (${workspaceId}::uuid, ${from}, now())
      ON CONFLICT (workspace_id) DO UPDATE
      SET dirty_from = LEAST(analytics_rollup_state.dirty_from, EXCLUDED.dirty_from),
          updated_at = now()`;
  }
}
