import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { IcpJobs } from '../infrastructure/icp-jobs.js';
import { IcpGenerationRunner } from './icp-generation.runner.js';

const MINUTE = 60_000;
const QUEUED_GRACE_MS = 2 * MINUTE;
const STALE_MS = 10 * MINUTE;
const TIMEOUT_MS = 30 * MINUTE;

/**
 * `icp-generation-stuck` (06-background-jobs §9): re-enqueues generations whose job was lost and
 * times out ones that stopped making progress (credits released). System context.
 */
@Injectable()
export class IcpGenerationStuckReconciler implements Reconciler {
  readonly key = 'icp-generation-stuck';
  readonly description = 'Re-drive or time out ICP generations that stopped making progress';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: IcpJobs,
    private readonly runner: IcpGenerationRunner,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = Date.now();
    const rows = await this.prisma.icpGeneration.findMany({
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
        triggeredByUserId: true,
      },
    });
    let acted = 0;
    for (const row of rows) {
      const age = now - row.updatedAt.getTime();
      if (row.status === 'RUNNING' && age < STALE_MS) continue;
      const ref = {
        workspaceId: row.workspaceId,
        generationId: row.id,
        actorUserId: row.triggeredByUserId,
        requestId: 'reconciler',
      };
      if (age >= TIMEOUT_MS) {
        await this.runner.fail(ref, 'TIMEOUT', 'generate');
        acted++;
        continue;
      }
      const state = await this.jobs.state(row.id);
      if (state === null) {
        if (await this.jobs.enqueue(ref)) acted++;
      } else if (state === 'completed' || state === 'failed') {
        if (await this.jobs.enqueue(ref, Math.floor(now / MINUTE))) acted++;
      }
    }
    return { examined: rows.length, acted };
  }
}
