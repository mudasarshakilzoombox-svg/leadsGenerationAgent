import { Inject, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { FILE_STORAGE, type FileStorage } from '../../../platform/files/index.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { ImportJobs } from '../infrastructure/import-jobs.js';
import { ImportRunner } from './import.runner.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const QUEUED_GRACE_MS = 5 * MINUTE;
const STALE_MS = 15 * MINUTE;
const MAX_RECOVERIES = 3;
/** Owner decision 2026-12-03 (ADR-0048). */
export const IMPORT_DRAFT_TTL_MS = DAY;
export const IMPORT_REPORT_TTL_MS = 30 * DAY;

/**
 * `import-stuck` (06-background-jobs §9, ADR-0048): a QUEUED import whose job was lost is
 * re-enqueued; a PROCESSING one with no progress for 15 minutes is re-driven (it resumes from
 * `rows_processed`); after 3 recoveries it fails with STUCK (rows imported so far are kept).
 */
@Injectable()
export class ImportStuckReconciler implements Reconciler {
  readonly key = 'import-stuck';
  readonly description = 'Re-drive or fail CSV imports that stopped making progress';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: ImportJobs,
    private readonly runner: ImportRunner,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = Date.now();
    const rows = await this.prisma.importBatch.findMany({
      where: {
        status: { in: ['QUEUED', 'PROCESSING'] },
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
        attestedByUserId: true,
      },
    });
    let acted = 0;
    for (const row of rows) {
      const age = now - row.updatedAt.getTime();
      if (row.status === 'PROCESSING' && age < STALE_MS) continue;
      const ref = {
        workspaceId: row.workspaceId,
        importId: row.id,
        actorUserId: row.attestedByUserId,
        requestId: 'reconciler',
      };
      const state = await this.jobs.state(row.id, row.recoveries > 0 ? row.recoveries : undefined);
      // A job that is waiting, delayed or running is not stuck.
      if (state && state !== 'completed' && state !== 'failed') continue;
      if (row.recoveries >= MAX_RECOVERIES) {
        await this.runner.fail(ref, 'STUCK');
        acted++;
        continue;
      }
      const next = row.recoveries + 1;
      const bumped = await this.prisma.importBatch.updateMany({
        where: { id: row.id, workspaceId: row.workspaceId, recoveries: row.recoveries },
        data: { recoveries: next },
      });
      if (bumped.count > 0 && (await this.jobs.enqueue(ref, next))) acted++;
    }
    return { examined: rows.length, acted };
  }
}

/**
 * `import-files-purge` (ADR-0048, owner decision 2026-12-03): uploads never started within 24 h
 * expire (file deleted); error reports are deleted 30 days after the import ended. Originals of
 * finished imports are already deleted by the runner; this also removes any it left behind.
 */
@Injectable()
export class ImportFilesPurgeReconciler implements Reconciler {
  readonly key = 'import-files-purge';
  readonly description = 'Expire unstarted CSV uploads after 24 h and error reports after 30 days';

  constructor(
    private readonly prisma: PrismaService,
    @Inject(FILE_STORAGE) private readonly files: FileStorage,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = Date.now();
    let acted = 0;
    const drafts = await this.prisma.importBatch.findMany({
      where: {
        status: { in: ['UPLOADED', 'MAPPING'] },
        createdAt: { lt: new Date(now - IMPORT_DRAFT_TTL_MS) },
      },
      take: 200,
      select: { id: true, workspaceId: true, fileStorageKey: true },
    });
    for (const d of drafts) {
      const moved = await this.prisma.importBatch.updateMany({
        where: { id: d.id, workspaceId: d.workspaceId, status: { in: ['UPLOADED', 'MAPPING'] } },
        data: { status: 'EXPIRED', errorCode: 'EXPIRED', finishedAt: new Date() },
      });
      if (moved.count > 0) {
        await this.files.delete(d.fileStorageKey);
        acted++;
      }
    }
    const reports = await this.prisma.importBatch.findMany({
      where: {
        errorReportKey: { not: null },
        finishedAt: { lt: new Date(now - IMPORT_REPORT_TTL_MS) },
      },
      take: 200,
      select: { id: true, workspaceId: true, errorReportKey: true, fileStorageKey: true },
    });
    for (const r of reports) {
      await this.files.delete(r.errorReportKey!);
      await this.files.delete(r.fileStorageKey);
      await this.prisma.importBatch.updateMany({
        where: { id: r.id, workspaceId: r.workspaceId },
        data: { errorReportKey: null },
      });
      acted++;
    }
    return { examined: drafts.length + reports.length, acted };
  }
}
