import { z } from 'zod';

/**
 * CSV import (PRD DISC-04, ADR-0030, ADR-0048): upload → map columns (auto-detected) → preview
 * 20 rows → lawful-basis attestation → background import → summary and error report. Rows become
 * contacts (and companies); leads too when an ICP is chosen.
 */

const id = z.uuid();
const iso = z.iso.datetime();

/** PRD DISC-04 AC1 and TM-08 limits. */
export const IMPORT_MAX_BYTES = 20 * 1024 * 1024;
export const IMPORT_MAX_ROWS = 50_000;
export const IMPORT_MAX_COLUMNS = 200;
export const IMPORT_MAX_FIELD_CHARS = 10_000;
export const IMPORT_MAX_ROW_BYTES = 1024 * 1024;
export const IMPORT_PREVIEW_ROWS = 20;

export const LAWFUL_BASES = ['LEGITIMATE_INTEREST', 'CONSENT', 'CUSTOMER_PROVIDED'] as const;
export const LawfulBasisSchema = z.enum(LAWFUL_BASES);
export type LawfulBasis = z.infer<typeof LawfulBasisSchema>;

/** Where a CSV column goes (our vocabulary). */
export const IMPORT_FIELDS = [
  'email',
  'firstName',
  'lastName',
  'fullName',
  'title',
  'companyName',
  'companyWebsite',
  'linkedinUrl',
  'country',
] as const;
export const ImportFieldSchema = z.enum(IMPORT_FIELDS);
export type ImportField = z.infer<typeof ImportFieldSchema>;

export const IMPORT_FIELD_LABELS: Record<ImportField, string> = {
  email: 'Email',
  firstName: 'First name',
  lastName: 'Last name',
  fullName: 'Full name',
  title: 'Job title',
  companyName: 'Company name',
  companyWebsite: 'Company website or domain',
  linkedinUrl: 'LinkedIn profile URL',
  country: 'Country',
};

/** CSV header → field (null = not imported). Each field may be used once. */
export const ColumnMappingSchema = z
  .record(z.string().max(500), ImportFieldSchema.nullable())
  .refine(
    (m) => {
      const used = Object.values(m).filter((v): v is ImportField => v !== null);
      return new Set(used).size === used.length;
    },
    { error: 'Map each field to one column only.' },
  );
export type ColumnMapping = z.infer<typeof ColumnMappingSchema>;

export const IMPORT_STATUSES = [
  'UPLOADED',
  'MAPPING',
  'QUEUED',
  'PROCESSING',
  'COMPLETED',
  'FAILED',
  'EXPIRED',
] as const;
export const ImportStatusSchema = z.enum(IMPORT_STATUSES);
export type ImportStatus = z.infer<typeof ImportStatusSchema>;

export const ImportProgressSchema = z.object({
  rowCount: z.int().nonnegative(),
  rowsProcessed: z.int().nonnegative(),
  /** New contacts. */
  imported: z.int().nonnegative(),
  /** Existing contacts whose blank fields were filled. */
  updated: z.int().nonnegative(),
  /** Existing contacts, nothing to add. */
  duplicates: z.int().nonnegative(),
  /** On a suppression list (never stored). */
  suppressed: z.int().nonnegative(),
  /** Webmail addresses, excluded companies, or past the plan's contact limit. */
  skipped: z.int().nonnegative(),
  /** Invalid rows: missing email and name, or a malformed email. */
  failed: z.int().nonnegative(),
  percent: z.int().min(0).max(100),
});
export type ImportProgress = z.infer<typeof ImportProgressSchema>;

export const ImportBatchSchema = z.object({
  id,
  /** The uploaded file's name, for display only. */
  fileName: z.string(),
  status: ImportStatusSchema,
  encoding: z.string().nullable(),
  columns: z.array(z.string()),
  mapping: z.record(z.string(), ImportFieldSchema.nullable()),
  icp: z.object({ id, name: z.string() }).nullable(),
  lawfulBasis: LawfulBasisSchema.nullable(),
  sourceDescription: z.string().nullable(),
  attestedAt: iso.nullable(),
  progress: ImportProgressSchema,
  hasErrorReport: z.boolean(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: iso,
  startedAt: iso.nullable(),
  finishedAt: iso.nullable(),
});
export type ImportBatch = z.infer<typeof ImportBatchSchema>;

/** First rows as uploaded (raw cells), for the mapping step. Never stored. */
export const ImportPreviewSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.string())),
});
export type ImportPreview = z.infer<typeof ImportPreviewSchema>;

export const ImportUploadResultSchema = z.object({
  import: ImportBatchSchema,
  preview: ImportPreviewSchema,
});
export type ImportUploadResult = z.infer<typeof ImportUploadResultSchema>;

export const UpdateImportMappingRequestSchema = z.strictObject({ mapping: ColumnMappingSchema });
export type UpdateImportMappingRequest = z.infer<typeof UpdateImportMappingRequestSchema>;

export const StartImportRequestSchema = z.strictObject({
  mapping: ColumnMappingSchema,
  /** PRD DISC-04 AC2: required; the import is blocked without it. */
  lawfulBasis: LawfulBasisSchema,
  sourceDescription: z
    .string()
    .trim()
    .min(10, 'Describe where the data comes from (at least 10 characters).')
    .max(300),
  /** Also create leads for this ACTIVE ICP. */
  icpId: id.nullable().optional(),
});
export type StartImportRequest = z.infer<typeof StartImportRequestSchema>;

export const ImportQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(10),
  cursor: z.string().min(1).max(512).optional(),
});
export type ImportQuery = z.infer<typeof ImportQuerySchema>;

export const ImportPageSchema = z.object({
  data: z.array(ImportBatchSchema),
  nextCursor: z.string().nullable(),
});
export type ImportPage = z.infer<typeof ImportPageSchema>;

/** Why a row was not imported (error report). */
export const IMPORT_ROW_REASONS = {
  MISSING_EMAIL_AND_NAME: 'Missing both email and name.',
  INVALID_EMAIL: 'The email address is not valid.',
  WEBMAIL: 'Personal email address; business contacts only.',
  SUPPRESSED: 'On your suppression list.',
  EXCLUDED_COMPANY: 'The company is marked as excluded or do-not-contact.',
  CONTACT_LIMIT: 'Not imported: your plan’s stored-contact limit was reached.',
  FIELD_TOO_LONG: 'A value is longer than allowed.',
} as const;
export type ImportRowReason = keyof typeof IMPORT_ROW_REASONS;
