import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { ACTIVE_STATUSES } from '../domain/index.js';
import { AnalysisJobs } from '../infrastructure/analysis-jobs.js';
import { AnalysisRunner } from './analysis-runner.js';

const MINUTE = 60_000;
/** A queued analysis with no job after this long lost its enqueue (API crash, Valkey blip). */
const QUEUED_GRACE_MS = 2 * MINUTE;
/** A crawl or extraction that made no progress for this long is re-driven. */
const STALE_MS = 10 * MINUTE;
/** …and given up on after this long (TIMEOUT, credits released). */
const TIMEOUT_MS = 30 * MINUTE;
const BATCH = 50;

/**
 * `website-analysis-stuck` (06-background-jobs §9): analyses whose status says work should be
 * happening but nothing has changed. Re-enqueues the stage's job (stable job id; a finished job
 * gets a new id) or fails the analysis with TIMEOUT. System context, reason RECONCILER.
 */
@Injectable()
export class WebsiteAnalysisStuckReconciler implements Reconciler {
  readonly key = 'website-analysis-stuck';
  readonly description = 'Re-drive or time out website analyses that stopped making progress';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: AnalysisJobs,
    private readonly runner: AnalysisRunner,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = Date.now();
    const rows = await this.prisma.websiteAnalysis.findMany({
      where: {
        status: { in: [...ACTIVE_STATUSES] },
        updatedAt: { lt: new Date(now - QUEUED_GRACE_MS) },
      },
      orderBy: { updatedAt: 'asc' },
      take: BATCH,
      select: {
        id: true,
        workspaceId: true,
        status: true,
        source: true,
        updatedAt: true,
        triggeredByUserId: true,
      },
    });
    let acted = 0;
    for (const row of rows) {
      const age = now - row.updatedAt.getTime();
      if (row.status !== 'QUEUED' && age < STALE_MS) continue;
      const stage =
        row.status === 'EXTRACTING' || row.source === 'PASTED_TEXT' ? 'extract' : 'crawl';
      const ref = {
        workspaceId: row.workspaceId,
        analysisId: row.id,
        actorUserId: row.triggeredByUserId,
        requestId: 'reconciler',
      };
      if (age >= TIMEOUT_MS) {
        await this.runner.fail(ref, 'TIMEOUT', stage);
        acted++;
        continue;
      }
      const state = await this.jobs.state(stage, row.id);
      if (state === null) {
        if (await this.jobs.enqueue(stage, ref)) acted++;
      } else if (state === 'completed' || state === 'failed') {
        if (await this.jobs.enqueue(stage, ref, Math.floor(now / MINUTE))) acted++;
      }
      // waiting / active / delayed: BullMQ still owns it (stalled jobs are re-queued by BullMQ).
    }
    return { examined: rows.length, acted };
  }
}

const PURGE_BATCH = 1_000;
const PURGE_MAX_BATCHES = 20;

/**
 * `crawled-page-content-purge` (DATABASE_DESIGN retention): page text is removed once its
 * analysis passes `content_purge_after` (finish + 90 days). URL, type, title and hash stay.
 */
@Injectable()
export class CrawledPageContentPurgeReconciler implements Reconciler {
  readonly key = 'crawled-page-content-purge';
  readonly description = 'Remove crawled page text after its retention period';

  constructor(private readonly prisma: PrismaService) {}

  async run(): Promise<ReconcileResult> {
    let acted = 0;
    for (let i = 0; i < PURGE_MAX_BATCHES; i++) {
      const count = await this.prisma.$executeRaw`
        UPDATE crawled_pages SET content_text = NULL
        WHERE id IN (
          SELECT cp.id FROM crawled_pages cp
          JOIN website_analyses wa ON wa.id = cp.analysis_id
          WHERE wa.content_purge_after < now() AND cp.content_text IS NOT NULL
          LIMIT ${PURGE_BATCH}
        )`;
      acted += count;
      if (count < PURGE_BATCH) break;
    }
    return { examined: acted, acted };
  }
}
