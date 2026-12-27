import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { ScoringJobs } from '../infrastructure/scoring-jobs.js';

/** Workspaces handled per sweep (the rest wait 5 minutes). */
const WORKSPACES_PER_SWEEP = 50;
/** A marker this old has lost its job (or never had one): enqueue again. */
const STALE_AFTER_MS = 2 * 60 * 1000;

/**
 * `scoring-pending` (06 §9, ADR-0052): leads still marked for scoring 2 minutes after the marker
 * was set (a lost job, an enqueue failure, a path that emits no event) get a `score.lead` job for
 * their workspace. The marker is set on every new lead by the database default.
 */
@Injectable()
export class ScoringPendingReconciler implements Reconciler {
  readonly key = 'scoring-pending';
  readonly description = 'Queue scoring for leads that are still waiting for a score';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: ScoringJobs,
  ) {}

  async run(): Promise<ReconcileResult> {
    const olderThan = new Date(Date.now() - STALE_AFTER_MS);
    const rows = await this.prisma.$queryRaw<Array<{ workspace_id: string }>>`
      SELECT DISTINCT l.workspace_id
        FROM leads l
        JOIN workspaces w ON w.id = l.workspace_id AND w.deleted_at IS NULL
       WHERE l.score_requested_at IS NOT NULL AND l.score_requested_at < ${olderThan}
       LIMIT ${WORKSPACES_PER_SWEEP}`;
    let acted = 0;
    for (const row of rows) {
      if (
        await this.jobs.enqueue({
          workspaceId: row.workspace_id,
          actorUserId: null,
          requestId: 'reconciler',
        })
      ) {
        acted += 1;
      }
    }
    return { examined: rows.length, acted };
  }
}
