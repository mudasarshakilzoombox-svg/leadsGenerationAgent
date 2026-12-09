// Data subject requests (PRD CMP-04, ADR-0059): access, erasure and objection requests logged by
// Owners and Admins, each with a 30-day due date. The access export is one JSON document.
import { z } from 'zod';
import { SuppressionEmailSchema, SuppressionReasonSchema } from './compliance.js';

const id = z.uuid();
const iso = z.iso.datetime();

export const DSAR_TYPES = ['ACCESS', 'ERASURE', 'OBJECTION'] as const;
export const DsarTypeSchema = z.enum(DSAR_TYPES);
export type DsarType = z.infer<typeof DsarTypeSchema>;

export const DSAR_STATUSES = [
  'RECEIVED',
  'VERIFYING',
  'IN_PROGRESS',
  'COMPLETED',
  'REJECTED',
] as const;
export const DsarStatusSchema = z.enum(DSAR_STATUSES);
export type DsarStatus = z.infer<typeof DsarStatusSchema>;

export const OPEN_DSAR_STATUSES = [
  'RECEIVED',
  'VERIFYING',
  'IN_PROGRESS',
] as const satisfies readonly DsarStatus[];

export function isOpenDsarStatus(status: DsarStatus): boolean {
  return (OPEN_DSAR_STATUSES as readonly string[]).includes(status);
}

/** CMP-04 AC3: a request is due 30 days after it was received. */
export const DSAR_DUE_DAYS = 30;
/** The due badge turns amber this many days before the due date. */
export const DSAR_DUE_SOON_DAYS = 7;
/** A request that arrived by email can be logged with a received date up to 30 days back. */
export const DSAR_RECEIVED_MAX_AGE_DAYS = 30;
/** Access and objection requests keep the address this long after they close (owner decision). */
export const DSAR_ADDRESS_RETENTION_DAYS = 30;
/** Access exports per workspace per hour (the same budget as the contacts export). */
export const DSAR_EXPORT_LIMIT_PER_HOUR = 10;
export const DSAR_NOTES_MAX = 2000;
export const DSAR_REJECTION_REASON_MAX = 500;

const DAY_MS = 86_400_000;

export type DsarDueState =
  | { kind: 'closed' }
  | { kind: 'due'; days: number }
  | { kind: 'due_soon'; days: number }
  | { kind: 'overdue'; days: number };

/**
 * Where an open request stands against its due date. `days` counts whole days: due in 0 days
 * means due today; overdue by 1 day means the due date was yesterday or earlier today minus 24 h.
 */
export function dsarDueState(
  request: { status: DsarStatus; dueAt: string | Date },
  now: Date,
): DsarDueState {
  if (!isOpenDsarStatus(request.status)) return { kind: 'closed' };
  const due = new Date(request.dueAt).getTime();
  const diff = due - now.getTime();
  if (diff < 0) return { kind: 'overdue', days: Math.max(1, Math.floor(-diff / DAY_MS)) };
  const days = Math.floor(diff / DAY_MS);
  return days < DSAR_DUE_SOON_DAYS ? { kind: 'due_soon', days } : { kind: 'due', days };
}

// ------------------------------------------------------------------ list and detail

export const DSAR_VIEWS = ['open', 'completed', 'rejected', 'all'] as const;
export const DsarViewSchema = z.enum(DSAR_VIEWS);
export type DsarView = z.infer<typeof DsarViewSchema>;

export const DsarListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(512).optional(),
  view: DsarViewSchema.default('open'),
  type: DsarTypeSchema.optional(),
});
export type DsarListQuery = z.infer<typeof DsarListQuerySchema>;

const UserRefSchema = z.object({ id, name: z.string().nullable() }).nullable();

export const DsarItemSchema = z.object({
  id,
  type: DsarTypeSchema,
  status: DsarStatusSchema,
  /** Null once the address was cleared (after an erasure, or 30 days after closing). */
  email: z.string().nullable(),
  receivedAt: iso,
  dueAt: iso,
  completedAt: iso.nullable(),
  rejectedAt: iso.nullable(),
  createdAt: iso,
  rowVersion: z.number().int(),
});
export type DsarItem = z.infer<typeof DsarItemSchema>;

export const DsarListSchema = z.object({
  data: z.array(DsarItemSchema),
  nextCursor: z.string().nullable(),
});
export type DsarList = z.infer<typeof DsarListSchema>;

/** What the workspace holds for the address right now (shown before the action runs). */
export const DsarPreviewSchema = z.object({
  contacts: z.number().int(),
  /** Of those, contacts in "Recently deleted" (an erasure removes them too). */
  deletedContacts: z.number().int(),
  leads: z.number().int(),
  listMemberships: z.number().int(),
  enrollments: z.number().int(),
  /** Enrollments that are pending, active or paused (an objection stops them). */
  liveEnrollments: z.number().int(),
  drafts: z.number().int(),
  conversations: z.number().int(),
  messages: z.number().int(),
  meetings: z.number().int(),
  verifications: z.number().int(),
  /** The suppression reason for the address, or null when it is not suppressed. */
  suppressed: SuppressionReasonSchema.nullable(),
});
export type DsarPreview = z.infer<typeof DsarPreviewSchema>;

export const DsarDetailSchema = DsarItemSchema.extend({
  identityConfirmedAt: iso.nullable(),
  identityConfirmedBy: UserRefSchema,
  handledBy: UserRefSchema,
  createdBy: UserRefSchema,
  rejectionReason: z.string().nullable(),
  exportedAt: iso.nullable(),
  notes: z.string().nullable(),
  /** What the action did: counts per kind of record (no personal data). */
  result: z.record(z.string(), z.number().int()),
  /** Null when the address is no longer held or the request is closed. */
  preview: DsarPreviewSchema.nullable(),
});
export type DsarDetail = z.infer<typeof DsarDetailSchema>;

// ------------------------------------------------------------------ requests

const NotesSchema = z.string().trim().max(DSAR_NOTES_MAX);

/** CMP-04 AC1. `receivedAt` defaults to now; it may be up to 30 days in the past. */
export const CreateDsarRequestSchema = z.strictObject({
  type: DsarTypeSchema,
  email: SuppressionEmailSchema,
  receivedAt: iso.optional(),
  notes: NotesSchema.optional(),
});
export type CreateDsarRequest = z.infer<typeof CreateDsarRequestSchema>;

export const UpdateDsarRequestSchema = z.strictObject({
  notes: NotesSchema.nullable(),
});
export type UpdateDsarRequest = z.infer<typeof UpdateDsarRequestSchema>;

/** The handler confirms they checked that the request comes from the person. */
export const ConfirmDsarIdentitySchema = z.strictObject({
  confirmed: z.literal(true, 'Confirm that you checked who sent the request.'),
});
export type ConfirmDsarIdentity = z.infer<typeof ConfirmDsarIdentitySchema>;

export const RejectDsarRequestSchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .min(1, 'Say why the request is refused.')
    .max(DSAR_REJECTION_REASON_MAX),
});
export type RejectDsarRequest = z.infer<typeof RejectDsarRequestSchema>;

/** Stable `reason` extensions on DSAR errors. */
export const DSAR_ERROR_REASONS = [
  'DSAR_ALREADY_OPEN',
  'DSAR_INVALID_TRANSITION',
  'DSAR_EXPORT_REQUIRED',
  'DSAR_ADDRESS_CLEARED',
  'DSAR_RECEIVED_AT_RANGE',
  'DSAR_WRONG_TYPE',
] as const;
export type DsarErrorReason = (typeof DSAR_ERROR_REASONS)[number];

// ------------------------------------------------------------------ access export

/** One JSON document with everything the workspace holds about the address (CMP-04 AC2). */
export const DsarExportSchema = z.object({
  format: z.literal('lga.dsar-export'),
  version: z.literal(1),
  generatedAt: iso,
  request: z.object({ id, type: DsarTypeSchema, receivedAt: iso }),
  subject: z.object({ email: z.string() }),
  /** Each contact with its sources, leads, lists, campaigns, drafts and meetings. */
  contacts: z.array(z.record(z.string(), z.unknown())),
  /** Sent and received messages linked to the person or addressed from or to the address. */
  messages: z.array(z.record(z.string(), z.unknown())),
  suppression: z
    .object({ reason: SuppressionReasonSchema, since: iso, source: z.string().nullable() })
    .nullable(),
  unsubscribes: z.array(z.object({ method: z.string(), occurredAt: iso })),
  emailVerifications: z.array(
    z.object({ result: z.string(), checkedAt: iso, provider: z.string().nullable() }),
  ),
});
export type DsarExport = z.infer<typeof DsarExportSchema>;
