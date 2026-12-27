import { ImportFieldSchema, type ImportBatch } from '@lga/contracts';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client.js';

export const importSelect = {
  id: true,
  workspaceId: true,
  fileName: true,
  fileStorageKey: true,
  status: true,
  encoding: true,
  columns: true,
  columnMapping: true,
  icpId: true,
  icp: { select: { id: true, name: true } },
  dataSourceId: true,
  lawfulBasis: true,
  sourceDescription: true,
  attestedAt: true,
  rowCount: true,
  rowsProcessed: true,
  rowsImported: true,
  rowsUpdated: true,
  rowsDuplicate: true,
  rowsSuppressed: true,
  rowsSkipped: true,
  rowsFailed: true,
  errorReportKey: true,
  errorCode: true,
  errorMessage: true,
  createdByUserId: true,
  createdAt: true,
  startedAt: true,
  finishedAt: true,
} satisfies Prisma.ImportBatchSelect;

export type ImportBatchRow = Prisma.ImportBatchGetPayload<{ select: typeof importSelect }>;

const ColumnsSchema = z.array(z.string()).catch([]);
const MappingSchema = z.record(z.string(), ImportFieldSchema.nullable()).catch({});

export const importColumnsOf = (row: { columns: unknown }): string[] =>
  ColumnsSchema.parse(row.columns);
export const importMappingOf = (row: { columnMapping: unknown }) =>
  MappingSchema.parse(row.columnMapping);

export function importPercent(
  row: Pick<ImportBatchRow, 'status' | 'rowCount' | 'rowsProcessed'>,
): number {
  if (row.status === 'COMPLETED') return 100;
  if (row.rowCount <= 0) return 0;
  return Math.max(0, Math.min(99, Math.floor((row.rowsProcessed / row.rowCount) * 100)));
}

export function toImportBatch(row: ImportBatchRow): ImportBatch {
  return {
    id: row.id,
    fileName: row.fileName,
    status: row.status,
    encoding: row.encoding,
    columns: importColumnsOf(row),
    mapping: importMappingOf(row),
    icp: row.icp,
    lawfulBasis: row.lawfulBasis,
    sourceDescription: row.sourceDescription,
    attestedAt: row.attestedAt?.toISOString() ?? null,
    progress: {
      rowCount: row.rowCount,
      rowsProcessed: row.rowsProcessed,
      imported: row.rowsImported,
      updated: row.rowsUpdated,
      duplicates: row.rowsDuplicate,
      suppressed: row.rowsSuppressed,
      skipped: row.rowsSkipped,
      failed: row.rowsFailed,
      percent: importPercent(row),
    },
    hasErrorReport:
      row.errorReportKey !== null && (row.status === 'COMPLETED' || row.status === 'FAILED'),
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}
