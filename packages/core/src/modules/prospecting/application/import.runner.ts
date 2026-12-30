import { text } from 'node:stream/consumers';
import { Inject, Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { IMPORT_MAX_FIELD_CHARS, IMPORT_ROW_REASONS, type ImportRowReason } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import {
  FILE_STORAGE,
  type FileStorage,
  fileKey,
  readableOf,
} from '../../../platform/files/index.js';
import {
  IMPORT_FINISHED,
  type ImportFinishedEvent,
} from '../../../platform/events/domain-events.js';
import { createTenantClient, type TenantClient } from '../../../tenancy/tenant-client.js';
import { EntitlementService } from '../../billing/index.js';
import { normalizeDomain, SuppressionChecker } from '../../compliance/index.js';
import {
  type CsvEncoding,
  csvLine,
  type ImportRow as ParsedRow,
  normalizeRow,
  type PersonaRef,
  rowProblem,
} from '../domain/index.js';
import { readCsv } from '../infrastructure/csv-reader.js';
import type { ImportJobRef } from '../infrastructure/import-jobs.js';
import { type AdmissionTarget, admitBatch } from './contact-admission.js';
import { importColumnsOf, importSelect, importMappingOf } from './import-mapper.js';

/** Rows per transaction: small enough for short transactions, large enough to be quick. */
export const IMPORT_BATCH_ROWS = 250;
const TX_OPTIONS = { maxWait: 15_000, timeout: 120_000 } as const;

export type ImportErrorCode = 'NOT_ATTESTED' | 'FILE_MISSING' | 'STUCK' | 'FAILED' | 'MALFORMED';

const MESSAGES: Record<ImportErrorCode | 'CONTACT_LIMIT', string> = {
  NOT_ATTESTED: 'This import was not attested. Upload the file again.',
  FILE_MISSING: 'The uploaded file is no longer available. Upload it again.',
  STUCK:
    'This import stopped making progress. Rows imported so far are kept; upload the rest again.',
  FAILED: 'This import could not finish. Rows imported so far are kept.',
  MALFORMED: 'The file could not be read to the end. Rows imported so far are kept.',
  CONTACT_LIMIT:
    'Some rows were not imported: your plan’s stored-contact limit was reached. Delete contacts or upgrade, then import the rest.',
};

/** Another delivery of this job advanced the import first: roll back and stop. */
class Superseded extends Error {}

interface Counts {
  imported: number;
  updated: number;
  duplicate: number;
  suppressed: number;
  skipped: number;
  failed: number;
}

/**
 * Worker side of CSV import (PRD DISC-04, ADR-0048). Streams the stored file in batches of 250
 * data rows. Per row: validate (missing email and name, malformed email), skip webmail,
 * suppressed addresses and domains, and excluded companies, then admit through the shared
 * ContactAdmission (dedupe by email, else name + company; blank fields filled on a match; lead
 * when an ICP was chosen; field provenance for every value). Counters and the `rows_processed`
 * cursor advance in the same transaction as the rows, so a redelivered job resumes exactly
 * where the last commit ended. Rows that are not imported go to the error report (row number and
 * reason). The original file is deleted when the import ends. Logs carry ids and counts only.
 */
@Injectable()
export class ImportRunner {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(FILE_STORAGE) private readonly files: FileStorage,
    private readonly suppressions: SuppressionChecker,
    private readonly entitlements: EntitlementService,
    private readonly events: EventEmitter2,
    @InjectPinoLogger(ImportRunner.name) private readonly logger: PinoLogger,
  ) {}

  async run(ref: ImportJobRef): Promise<'completed' | 'failed' | 'skipped'> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const where = { id: ref.importId, workspaceId: ref.workspaceId };
    const row = await db.importBatch.findFirst({ where, select: importSelect });
    if (!row || (row.status !== 'QUEUED' && row.status !== 'PROCESSING')) return 'skipped';
    if (row.status === 'QUEUED') {
      const claimed = await db.importBatch.updateMany({
        where: { ...where, status: 'QUEUED' },
        data: { status: 'PROCESSING', startedAt: new Date() },
      });
      if (claimed.count === 0) return 'skipped';
    }
    if (!row.lawfulBasis || !row.dataSourceId) return this.fail(ref, 'NOT_ATTESTED');
    if (!(await this.files.exists(row.fileStorageKey))) return this.fail(ref, 'FILE_MISSING');

    const columns = importColumnsOf(row);
    const mapping = importMappingOf(row);
    const personas = row.icpId ? await this.personas(db, ref.workspaceId, row.icpId) : [];
    const target: AdmissionTarget = {
      workspaceId: ref.workspaceId,
      lawfulBasis: row.lawfulBasis,
      source: 'IMPORT',
      contactDataSourceId: row.dataSourceId,
      companyDataSourceId: row.dataSourceId,
      lead: row.icpId ? { icpId: row.icpId, personas, importBatchId: row.id } : null,
      fillBlanks: true,
    };
    const ctx = { db, ref, columns, mapping, target, reportKey: this.reportKey(ref) };

    let processed = row.rowsProcessed;
    let seen = 0;
    let header = true;
    let pending: Array<{ rowNumber: number; cells: string[] }> = [];
    try {
      const stream = await this.files.get(row.fileStorageKey);
      for await (const { cells } of readCsv(
        stream,
        (row.encoding as CsvEncoding | null) ?? 'utf-8',
      )) {
        if (header) {
          header = false;
          continue;
        }
        seen += 1;
        if (seen <= processed) continue;
        pending.push({ rowNumber: seen + 1, cells });
        if (pending.length >= IMPORT_BATCH_ROWS) {
          await this.batch(ctx, processed, pending);
          processed += pending.length;
          pending = [];
        }
      }
      if (pending.length > 0) {
        await this.batch(ctx, processed, pending);
        processed += pending.length;
      }
    } catch (error) {
      if (error instanceof Superseded) return 'skipped';
      throw error;
    }
    return this.finish(ref);
  }

  /** Marks the import FAILED (rows imported so far stay), finalises the report, deletes the file. */
  async fail(
    ref: Pick<ImportJobRef, 'workspaceId' | 'importId'> & { actorUserId?: string | null },
    code: ImportErrorCode,
  ): Promise<'failed'> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const where = { id: ref.importId, workspaceId: ref.workspaceId };
    const moved = await db.importBatch.updateMany({
      where: { ...where, status: { in: ['QUEUED', 'PROCESSING'] } },
      data: {
        status: 'FAILED',
        errorCode: code,
        errorMessage: MESSAGES[code],
        finishedAt: new Date(),
      },
    });
    if (moved.count > 0) {
      await this.cleanUp(db, ref);
      this.logger.warn(
        { workspaceId: ref.workspaceId, importId: ref.importId, code },
        'Import failed',
      );
      this.emit(ref, 'FAILED');
    }
    return 'failed';
  }

  private async finish(ref: ImportJobRef): Promise<'completed' | 'skipped'> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const where = { id: ref.importId, workspaceId: ref.workspaceId };
    const moved = await db.importBatch.updateMany({
      where: { ...where, status: 'PROCESSING' },
      data: { status: 'COMPLETED', finishedAt: new Date() },
    });
    if (moved.count === 0) return 'skipped';
    await this.cleanUp(db, ref);
    const counts = await db.importBatch.findFirst({
      where,
      select: { rowCount: true, rowsImported: true, rowsUpdated: true, rowsFailed: true },
    });
    this.logger.info(
      { workspaceId: ref.workspaceId, importId: ref.importId, ...counts },
      'Import finished',
    );
    this.emit(ref, 'COMPLETED');
    return 'completed';
  }

  /** Finalises the error report (deduped by row, sorted) and deletes the uploaded file. */
  private async cleanUp(
    db: TenantClient,
    ref: Pick<ImportJobRef, 'workspaceId' | 'importId'>,
  ): Promise<void> {
    const where = { id: ref.importId, workspaceId: ref.workspaceId };
    const reportKey = this.reportKey(ref);
    let hasReport = false;
    if (await this.files.exists(reportKey)) {
      const lines = new Map<number, string>();
      for (const line of (await text(await this.files.get(reportKey))).split('\r\n')) {
        const comma = line.indexOf(',');
        const rowNumber = Number(line.slice(0, comma));
        if (comma > 0 && Number.isInteger(rowNumber)) lines.set(rowNumber, `${line}\r\n`);
      }
      if (lines.size > 0) {
        const body = [...lines.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, l]) => l)
          .join('');
        await this.files.put(reportKey, readableOf(csvLine(['row', 'reason']) + body));
        hasReport = true;
      } else {
        await this.files.delete(reportKey);
      }
    }
    const row = await db.importBatch.findFirst({ where, select: { fileStorageKey: true } });
    await db.importBatch.updateMany({
      where,
      data: { errorReportKey: hasReport ? reportKey : null },
    });
    if (row) await this.files.delete(row.fileStorageKey);
  }

  private reportKey(ref: Pick<ImportJobRef, 'workspaceId' | 'importId'>): string {
    return fileKey(ref.workspaceId, 'reports', ref.importId);
  }

  private emit(
    ref: Pick<ImportJobRef, 'workspaceId' | 'importId'> & { actorUserId?: string | null },
    status: ImportFinishedEvent['status'],
  ): void {
    const event: ImportFinishedEvent = {
      workspaceId: ref.workspaceId,
      importBatchId: ref.importId,
      status,
      actorUserId: ref.actorUserId ?? null,
    };
    this.events.emit(IMPORT_FINISHED, event);
  }

  private async personas(
    db: TenantClient,
    workspaceId: string,
    icpId: string,
  ): Promise<PersonaRef[]> {
    const rows = await db.targetSegment.findMany({
      where: { workspaceId, icpId },
      select: { id: true, titleKeywords: true, seniorities: true, departments: true },
      orderBy: { priority: 'asc' },
    });
    return rows.map((r) => ({
      id: r.id,
      titleKeywords: r.titleKeywords,
      seniorities: r.seniorities.filter((s) => s !== 'UNKNOWN'),
      departments: r.departments as PersonaRef['departments'],
    }));
  }

  /** One batch: classify, check suppressions and exclusions, admit, advance the cursor atomically. */
  private async batch(
    ctx: {
      db: TenantClient;
      ref: ImportJobRef;
      columns: string[];
      mapping: Record<string, string | null>;
      target: AdmissionTarget;
      reportKey: string;
    },
    start: number,
    rows: Array<{ rowNumber: number; cells: string[] }>,
  ): Promise<void> {
    const { db, ref, columns, target } = ctx;
    const counts: Counts = {
      imported: 0,
      updated: 0,
      duplicate: 0,
      suppressed: 0,
      skipped: 0,
      failed: 0,
    };
    const report: Array<[number, ImportRowReason]> = [];
    const valid: Array<{ rowNumber: number; row: ParsedRow }> = [];

    for (const { rowNumber, cells } of rows) {
      if (cells.some((c) => c.length > IMPORT_MAX_FIELD_CHARS)) {
        counts.failed++;
        report.push([rowNumber, 'FIELD_TOO_LONG']);
        continue;
      }
      const record = Object.fromEntries(columns.map((c, i) => [c, cells[i] ?? '']));
      const row = normalizeRow(record, ctx.mapping as Parameters<typeof normalizeRow>[1]);
      const problem = rowProblem(row);
      if (problem) {
        if (problem === 'WEBMAIL') counts.skipped++;
        else counts.failed++;
        report.push([rowNumber, problem]);
        continue;
      }
      valid.push({ rowNumber, row });
    }

    // Suppression (CMP-01 AC2: at import) and excluded companies, checked before any write.
    const domains = [
      ...new Set(valid.flatMap((v) => (v.row.companyDomain ? [v.row.companyDomain] : []))),
    ];
    const check = await this.suppressions.check(ref.workspaceId, {
      emails: valid.flatMap((v) => (v.row.email ? [v.row.email] : [])),
      domains,
    });
    const excluded = new Set(
      domains.length === 0
        ? []
        : (
            await db.company.findMany({
              where: {
                workspaceId: ref.workspaceId,
                domain: { in: domains },
                deletedAt: null,
                status: { in: ['EXCLUDED', 'DO_NOT_CONTACT'] },
              },
              select: { domain: true },
            })
          ).map((c) => c.domain),
    );
    const admissible = valid.filter(({ rowNumber, row }) => {
      const domain = row.companyDomain ? normalizeDomain(row.companyDomain) : null;
      if ((row.email && check.emails.has(row.email)) || (domain && check.domains.has(domain))) {
        counts.suppressed++;
        report.push([rowNumber, 'SUPPRESSED']);
        return false;
      }
      if (domain && excluded.has(domain)) {
        counts.skipped++;
        report.push([rowNumber, 'EXCLUDED_COMPANY']);
        return false;
      }
      return true;
    });

    let limitHit = false;
    await db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      // Counted under the limit's lock, so parallel imports, runs and adds never pass it together.
      const room = await this.entitlements.room(tx, ref.workspaceId, 'contactsStored', () =>
        tx.contact.count({ where: { deletedAt: null } }),
      );
      const outcomes = await admitBatch(
        tx,
        target,
        admissible.map(({ row }) => ({
          person: {
            email: row.email,
            firstName: row.firstName,
            lastName: row.lastName,
            fullName: row.fullName,
            title: row.title,
            seniority: null,
            department: null,
            linkedinUrl: row.linkedinUrl,
            country: row.country,
          },
          company: row.companyDomain ? { domain: row.companyDomain, name: row.companyName } : null,
        })),
        room.left,
      );
      outcomes.forEach((outcome, i) => {
        if (outcome === 'new') counts.imported++;
        else if (outcome === 'updated') counts.updated++;
        else if (outcome === 'duplicate') counts.duplicate++;
        else {
          counts.skipped++;
          limitHit = true;
          report.push([admissible[i]!.rowNumber, 'CONTACT_LIMIT']);
        }
      });
      const advanced = await tx.importBatch.updateMany({
        where: {
          id: ref.importId,
          workspaceId: ref.workspaceId,
          status: 'PROCESSING',
          rowsProcessed: start,
        },
        data: {
          rowsProcessed: start + rows.length,
          rowsImported: { increment: counts.imported },
          rowsUpdated: { increment: counts.updated },
          rowsDuplicate: { increment: counts.duplicate },
          rowsSuppressed: { increment: counts.suppressed },
          rowsSkipped: { increment: counts.skipped },
          rowsFailed: { increment: counts.failed },
          ...(limitHit ? { errorCode: 'CONTACT_LIMIT', errorMessage: MESSAGES.CONTACT_LIMIT } : {}),
        },
      });
      if (advanced.count === 0) throw new Superseded();
    }, TX_OPTIONS);

    if (report.length > 0) {
      report.sort((a, b) => a[0] - b[0]);
      await this.files.append(
        ctx.reportKey,
        report.map(([n, reason]) => csvLine([n, IMPORT_ROW_REASONS[reason]])).join(''),
      );
    }
  }
}
