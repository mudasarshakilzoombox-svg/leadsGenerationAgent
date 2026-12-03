import type { Readable } from 'node:stream';
import { Inject, Injectable } from '@nestjs/common';
import {
  type ColumnMapping,
  ColumnMappingSchema,
  IMPORT_MAX_BYTES,
  IMPORT_PREVIEW_ROWS,
  type ImportBatch,
  type ImportPreview,
  type ImportUploadResult,
  type StartImportRequest,
  StartImportRequestSchema,
} from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { uuidv7 } from '../../../database/uuidv7.js';
import { DomainError } from '../../../errors/domain-error.js';
import {
  FILE_STORAGE,
  type FileStorage,
  fileKey,
  FileTooLargeError,
} from '../../../platform/files/index.js';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { PlanLimitPolicy } from '../../billing/index.js';
import {
  type CsvEncoding,
  detectMapping,
  displayFileName,
  hasCsvExtension,
  mappingProblem,
  sniffCsv,
} from '../domain/index.js';
import {
  CSV_REJECT_MESSAGES,
  CsvRejected,
  inspectCsv,
  previewCsv,
} from '../infrastructure/csv-reader.js';
import { ImportJobs } from '../infrastructure/import-jobs.js';
import { importColumnsOf } from './import-mapper.js';
import { ImportQueries } from './import.queries.js';

const UPLOAD_LIMIT = { scope: 'ws:import-upload', limit: 30, windowSeconds: 60 * 60 } as const;
const SNIFF_BYTES = 4096;

/**
 * CSV import, API side (PRD DISC-04, ADR-0030, ADR-0048): a streamed upload to private storage
 * (sniffed, then one validating pass with the TM-08 limits), the mapping step with a 20-row
 * preview, the lawful-basis attestation, and the start (enqueued after commit). The rows are
 * imported by the worker (`ImportRunner`). The uploaded file name is display text only.
 */
@Injectable()
export class ImportService {
  constructor(
    @Inject(FILE_STORAGE) private readonly files: FileStorage,
    private readonly queries: ImportQueries,
    private readonly limits: PlanLimitPolicy,
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
    private readonly jobs: ImportJobs,
    @InjectPinoLogger(ImportService.name) private readonly logger: PinoLogger,
  ) {}

  /** DISC-04 AC1: upload (≤ 20 MB, ≤ 50,000 rows), detect columns and suggest a mapping. */
  async upload(
    access: WorkspaceAccess,
    file: { fileName: string | undefined; stream: Readable },
    meta: RequestMeta,
  ): Promise<ImportUploadResult> {
    if (!hasCsvExtension(file.fileName)) {
      file.stream.resume();
      throw rejected('NOT_CSV', 'Upload a .csv file (export your spreadsheet as CSV first).');
    }
    await this.limiter.consume(
      UPLOAD_LIMIT,
      access.workspaceId,
      'Too many uploads recently. Try again later.',
    );
    const id = uuidv7();
    const key = fileKey(access.workspaceId, 'imports', id);
    let stored: { size: number; sha256: string };
    try {
      stored = await this.files.put(key, file.stream, { maxBytes: IMPORT_MAX_BYTES });
    } catch (error) {
      file.stream.resume();
      if (error instanceof FileTooLargeError) {
        throw new DomainError(
          'PAYLOAD_TOO_LARGE',
          'The file is larger than 20 MB. Split it and upload the parts.',
          {
            extensions: { reason: 'TOO_LARGE', maxBytes: IMPORT_MAX_BYTES },
          },
        );
      }
      throw error;
    }

    let encoding: CsvEncoding;
    let columns: string[];
    let rowCount: number;
    try {
      const sniff = sniffCsv(await this.head(key));
      if (!sniff.ok) {
        throw rejected(
          sniff.reason === 'empty' ? 'EMPTY' : 'NOT_CSV',
          sniff.reason === 'empty' ? CSV_REJECT_MESSAGES.EMPTY : 'This is not a text CSV file.',
        );
      }
      encoding = sniff.encoding;
      ({ columns, rowCount } = await inspectCsv(await this.files.get(key), encoding));
    } catch (error) {
      await this.files.delete(key);
      if (error instanceof CsvRejected) {
        throw rejected(
          error.reason,
          `${CSV_REJECT_MESSAGES[error.reason]}${error.line ? ` (line ${error.line})` : ''}`,
          error.line,
        );
      }
      throw error;
    }

    const row = await access.db.importBatch.create({
      data: {
        id,
        workspaceId: access.workspaceId,
        fileName: displayFileName(file.fileName),
        fileStorageKey: key,
        fileSha256: stored.sha256,
        fileSizeBytes: stored.size,
        status: 'MAPPING',
        encoding,
        columns,
        columnMapping: detectMapping(columns),
        rowCount,
        createdByUserId: access.userId,
      },
      select: { id: true },
    });
    await this.audit.record(
      {
        action: 'import.uploaded',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'import_batch',
        targetId: row.id,
        metadata: { rows: rowCount, bytes: stored.size, encoding },
      },
      meta,
      access.db,
    );
    return {
      import: await this.queries.get(access, row.id),
      preview: await this.preview(access, row.id),
    };
  }

  /** DISC-04 AC1: the first 20 rows as uploaded (parsed on demand; never stored). */
  async preview(access: WorkspaceAccess, importId: string): Promise<ImportPreview> {
    const row = await this.queries.row(access, importId);
    const columns = importColumnsOf(row);
    if (row.status !== 'MAPPING' || !(await this.files.exists(row.fileStorageKey))) {
      return { columns, rows: [] };
    }
    const rows = await previewCsv(
      await this.files.get(row.fileStorageKey),
      (row.encoding as CsvEncoding | null) ?? 'utf-8',
      columns.length,
      IMPORT_PREVIEW_ROWS,
    );
    return { columns, rows };
  }

  async updateMapping(
    access: WorkspaceAccess,
    importId: string,
    mapping: ColumnMapping,
  ): Promise<ImportBatch> {
    const row = await this.queries.row(access, importId);
    this.assertMapping(row.status, mapping, importColumnsOf(row));
    const updated = await access.db.importBatch.updateMany({
      where: { id: importId, workspaceId: access.workspaceId, status: 'MAPPING' },
      data: { columnMapping: mapping },
    });
    if (updated.count === 0) throw new DomainError('CONFLICT', 'This import has already started.');
    return this.queries.get(access, importId);
  }

  /**
   * DISC-04 AC2: the attestation (lawful basis + source description) is required. Starts the
   * import: the batch's provenance row, the audit entry with the attestation, then the job.
   */
  async start(
    access: WorkspaceAccess,
    importId: string,
    input: StartImportRequest,
    meta: RequestMeta,
  ): Promise<ImportBatch> {
    const body = StartImportRequestSchema.parse(input);
    const row = await this.queries.row(access, importId);
    this.assertMapping(row.status, body.mapping, importColumnsOf(row));
    if (!(await this.files.exists(row.fileStorageKey))) {
      throw new DomainError(
        'ILLEGAL_STATE_TRANSITION',
        'The uploaded file has expired. Upload it again.',
        {
          extensions: { reason: 'FILE_EXPIRED' },
        },
      );
    }
    if (body.icpId) {
      const icp = await access.db.icp.findFirst({
        where: { id: body.icpId, workspaceId: access.workspaceId, deletedAt: null },
        select: { status: true },
      });
      if (!icp) throw new DomainError('NOT_FOUND', 'ICP not found.');
      if (icp.status !== 'ACTIVE') {
        throw new DomainError(
          'ILLEGAL_STATE_TRANSITION',
          'Choose an active ICP, or import without one.',
          {
            extensions: { reason: 'ICP_NOT_ACTIVE' },
          },
        );
      }
    }
    // Stored-contact limit (PRD §8.3, 10-billing §4): pre-check here, per batch in the runner.
    const [used, limit] = await Promise.all([
      access.db.contact.count({ where: { workspaceId: access.workspaceId, deletedAt: null } }),
      this.limits.limitFor(access.workspaceId, 'contactsStored'),
    ]);
    this.limits.assertWithin(
      'contactsStored',
      used,
      limit,
      'Delete contacts you no longer need, or upgrade, to import more.',
    );

    const now = new Date();
    await access.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`import:${access.workspaceId}`}, 0))`;
      const active = await tx.importBatch.count({
        where: { workspaceId: access.workspaceId, status: { in: ['QUEUED', 'PROCESSING'] } },
      });
      if (active) {
        throw new DomainError(
          'CONFLICT',
          'Another import is running. Wait for it to finish, then start this one.',
        );
      }
      const source = await tx.dataSource.create({
        data: {
          workspaceId: access.workspaceId,
          type: 'CSV_IMPORT',
          provider: 'csv_import',
          importBatchId: importId,
          lawfulBasis: body.lawfulBasis,
          retrievedAt: now,
          actorUserId: access.userId,
        },
        select: { id: true },
      });
      const moved = await tx.importBatch.updateMany({
        where: { id: importId, workspaceId: access.workspaceId, status: 'MAPPING' },
        data: {
          status: 'QUEUED',
          columnMapping: body.mapping,
          icpId: body.icpId ?? null,
          dataSourceId: source.id,
          lawfulBasis: body.lawfulBasis,
          sourceDescription: body.sourceDescription,
          attestedByUserId: access.userId,
          attestedAt: now,
        },
      });
      if (moved.count === 0) throw new DomainError('CONFLICT', 'This import has already started.');
      await this.audit.record(
        {
          action: 'import.started',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'import_batch',
          targetId: importId,
          metadata: {
            lawfulBasis: body.lawfulBasis,
            sourceDescription: body.sourceDescription,
            rows: row.rowCount,
            icpId: body.icpId ?? null,
          },
        },
        meta,
        tx,
      );
    });
    await this.jobs.enqueue({
      workspaceId: access.workspaceId,
      importId,
      actorUserId: access.userId,
      requestId: meta.requestId ?? 'api',
    });
    return this.queries.get(access, importId);
  }

  /** Discards an upload that was never started (the file is deleted). */
  async discard(access: WorkspaceAccess, importId: string, meta: RequestMeta): Promise<void> {
    const row = await this.queries.row(access, importId);
    if (row.status !== 'MAPPING' && row.status !== 'UPLOADED') {
      throw new DomainError(
        'ILLEGAL_STATE_TRANSITION',
        'Only an import that has not started can be discarded.',
      );
    }
    const removed = await access.db.importBatch.updateMany({
      where: {
        id: importId,
        workspaceId: access.workspaceId,
        status: { in: ['MAPPING', 'UPLOADED'] },
      },
      data: { status: 'EXPIRED', errorCode: 'DISCARDED', finishedAt: new Date() },
    });
    if (removed.count === 0) throw new DomainError('CONFLICT', 'This import has already started.');
    await this.files.delete(row.fileStorageKey);
    await this.audit.record(
      {
        action: 'import.discarded',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'import_batch',
        targetId: importId,
      },
      meta,
      access.db,
    );
  }

  /** DISC-04 AC3: the error report (row number and reason only), after a tenant-scoped lookup. */
  async errorReport(
    access: WorkspaceAccess,
    importId: string,
  ): Promise<{ fileName: string; stream: Readable }> {
    const row = await this.queries.row(access, importId);
    if (!row.errorReportKey || (row.status !== 'COMPLETED' && row.status !== 'FAILED')) {
      throw new DomainError('NOT_FOUND', 'This import has no error report.');
    }
    if (!(await this.files.exists(row.errorReportKey))) {
      throw new DomainError(
        'NOT_FOUND',
        'The error report has expired (reports are kept 30 days).',
      );
    }
    const base =
      row.fileName
        .replace(/\.csv$/i, '')
        .replace(/[^\w.-]+/g, '-')
        .slice(0, 80) || 'import';
    return { fileName: `${base}-errors.csv`, stream: await this.files.get(row.errorReportKey) };
  }

  private assertMapping(status: string, mapping: ColumnMapping, columns: string[]): void {
    if (status !== 'MAPPING') {
      throw new DomainError('ILLEGAL_STATE_TRANSITION', 'This import has already started.');
    }
    const parsed = ColumnMappingSchema.safeParse(mapping);
    if (!parsed.success) {
      throw new DomainError('VALIDATION_FAILED', 'Map each field to one column only.', {
        errors: [
          { pointer: '/mapping', code: 'duplicate', message: 'Map each field to one column only.' },
        ],
      });
    }
    const problem = mappingProblem(mapping, columns);
    if (problem) {
      throw new DomainError(
        'UNPROCESSABLE',
        problem === 'NO_EMAIL_OR_NAME'
          ? 'Map an email column, or a name (full name, or first and last name).'
          : 'The mapping names a column that is not in the file.',
        { extensions: { reason: problem } },
      );
    }
  }

  /** The first bytes of a stored file, for the content sniff. */
  private async head(key: string): Promise<Uint8Array> {
    const stream = await this.files.get(key);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= SNIFF_BYTES) break;
    }
    stream.destroy();
    return Uint8Array.from(Buffer.concat(chunks).subarray(0, SNIFF_BYTES));
  }
}

function rejected(reason: string, message: string, line: number | null = null): DomainError {
  return new DomainError('UNPROCESSABLE', message, {
    extensions: { reason, ...(line ? { line } : {}) },
  });
}
