import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { DiscoveryJobs } from '../infrastructure/discovery-jobs.js';
import { DiscoveryRunner } from './discovery.runner.js';

const MINUTE = 60_000;
const QUEUED_GRACE_MS = 5 * MINUTE;
const STALE_MS = 15 * MINUTE;
const MAX_RECOVERIES = 3;

/**
 * `discovery-run-stuck` (06-background-jobs §9, ADR-0047): a QUEUED run whose job was lost is
 * re-enqueued; a RUNNING run that made no progress for 15 minutes is re-driven (it resumes from
 * `companies_processed`), and after 3 recoveries it fails with STUCK (partial results kept).
 * System context.
 */
@Injectable()
export class DiscoveryRunStuckReconciler implements Reconciler {
  readonly key = 'discovery-run-stuck';
  readonly description = 'Re-drive or fail discovery runs that stopped making progress';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: DiscoveryJobs,
    private readonly runner: DiscoveryRunner,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = Date.now();
    const rows = await this.prisma.discoveryRun.findMany({
      where: {
        status: { in: ['QUEUED', 'RUNNING'] },
        updatedAt: { lt: new Date(now - QUEUED_GRACE_MS) },
      },
      orderBy: { updatedAt: 'asc' },
      take: 50,
      select: {
        id: true,
        workspaceId: true,
        status: true,
        updatedAt: true,
        recoveries: true,
        createdByUserId: true,
      },
    });
    let acted = 0;
    for (const row of rows) {
      const age = now - row.updatedAt.getTime();
      if (row.status === 'RUNNING' && age < STALE_MS) continue;
      const ref = {
        workspaceId: row.workspaceId,
        runId: row.id,
        actorUserId: row.createdByUserId,
        requestId: 'reconciler',
      };
      const retry = row.recoveries > 0 ? row.recoveries : undefined;
      const state = await this.jobs.state(row.id, retry);
      // A job that is still queued, delayed (rate limit) or running is not stuck.
      if (state && state !== 'completed' && state !== 'failed') continue;
      if (row.recoveries >= MAX_RECOVERIES) {
        await this.runner.fail(ref, 'STUCK');
        acted++;
        continue;
      }
      const next = row.recoveries + 1;
      const bumped = await this.prisma.discoveryRun.updateMany({
        where: { id: row.id, workspaceId: row.workspaceId, recoveries: row.recoveries },
        data: { recoveries: next },
      });
      if (bumped.count > 0 && (await this.jobs.enqueue(ref, next))) acted++;
    }
    return { examined: rows.length, acted };
  }
}
