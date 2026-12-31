// Super Admin console (PRD SA-01 to SA-06; ADR-0062, ADR-0071). Every route needs a Super Admin on
// an allow-listed address with a two-step check from the last 12 hours.
import { z } from 'zod';
import { AUDIT_ACTION_KEYS } from './audit.js';
import { SendingStandingSchema } from './account.js';
import { PLAN_KEYS } from './plans.js';

const id = z.uuid();
const iso = z.iso.datetime();
const reason = z.string().trim().min(3, 'Give a reason.').max(500);

export const KILL_SWITCH_SCOPES = [
  'SENDING_GLOBAL',
  'SENDING_WORKSPACE',
  'SENDING_MAILBOX',
  'AI_GLOBAL',
  'AI_WORKSPACE',
  'AI_TASK',
  'PROVIDER',
] as const;
export type KillSwitchScope = (typeof KILL_SWITCH_SCOPES)[number];

export const KillSwitchSchema = z.object({
  id,
  scope: z.enum(KILL_SWITCH_SCOPES),
  workspaceId: id.nullable(),
  /** Mailbox id, AI task key or provider key, depending on the scope. */
  target: z.string().nullable(),
  reason: z.string(),
  setByUserId: id.nullable(),
  setAt: iso,
  clearedAt: iso.nullable(),
  clearedByUserId: id.nullable(),
});
export type KillSwitch = z.infer<typeof KillSwitchSchema>;

export const KillSwitchListQuerySchema = z.object({
  includeCleared: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

/** POST /admin/kill-switches. */
export const SetKillSwitchRequestSchema = z.strictObject({
  scope: z.enum(KILL_SWITCH_SCOPES),
  workspaceId: id.nullable().optional(),
  target: z.string().trim().min(1).max(64).nullable().optional(),
  reason,
});
export type SetKillSwitchRequest = z.infer<typeof SetKillSwitchRequestSchema>;

export const SetKillSwitchResultSchema = z.object({
  killSwitch: KillSwitchSchema,
  /** False when the same switch was already on (nothing changed). */
  created: z.boolean(),
});
export type SetKillSwitchResult = z.infer<typeof SetKillSwitchResultSchema>;

/** PATCH /admin/workspaces/:id/standing. */
export const SetStandingRequestSchema = z.strictObject({
  standing: SendingStandingSchema,
  reason,
});
export type SetStandingRequest = z.infer<typeof SetStandingRequestSchema>;

export const SetStandingResultSchema = z.object({
  previous: SendingStandingSchema,
  standing: SendingStandingSchema,
  changed: z.boolean(),
  campaignsPaused: z.number().int(),
});
export type SetStandingResult = z.infer<typeof SetStandingResultSchema>;

// ---------------------------------------------------------------- two-step sign-in (ADR-0071)

export const MfaStatusSchema = z.object({
  enrolled: z.boolean(),
  /** Until when this sign-in counts as checked; null when a code is needed. */
  verifiedUntil: iso.nullable(),
  recoveryCodesLeft: z.number().int().nonnegative(),
});
export type MfaStatus = z.infer<typeof MfaStatusSchema>;

export const MfaSetupSchema = z.object({ secret: z.string(), uri: z.string() });
export type MfaSetup = z.infer<typeof MfaSetupSchema>;

/** Six digits from the app, or a recovery code. */
export const MfaCodeRequestSchema = z.strictObject({
  code: z.string().trim().min(6, 'Enter the code.').max(20),
});
export type MfaCodeRequest = z.infer<typeof MfaCodeRequestSchema>;

export const RecoveryCodesSchema = z.object({ recoveryCodes: z.array(z.string()) });
export type RecoveryCodes = z.infer<typeof RecoveryCodesSchema>;

// ---------------------------------------------------------------- workspace directory (SA-01)

export const ADMIN_WORKSPACE_SORTS = ['newest', 'name', 'sends', 'bounces', 'activity'] as const;
export const AdminWorkspaceQuerySchema = z.object({
  /** Part of the name, or a workspace id. */
  q: z.string().trim().max(100).optional(),
  plan: z.enum(PLAN_KEYS).optional(),
  status: z.enum(['TRIALING', 'ACTIVE', 'PAST_DUE', 'READ_ONLY', 'PENDING_DELETION']).optional(),
  standing: SendingStandingSchema.optional(),
  /** Anything but Good (SA-02 AC2). */
  flagged: z.enum(['1']).optional(),
  sort: z.enum(ADMIN_WORKSPACE_SORTS).default('newest'),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type AdminWorkspaceQuery = z.infer<typeof AdminWorkspaceQuerySchema>;

export const AdminWorkspaceSchema = z.object({
  id,
  name: z.string(),
  slug: z.string(),
  planKey: z.string(),
  status: z.string(),
  standing: SendingStandingSchema,
  standingReason: z.string().nullable(),
  createdAt: iso,
  trialEndsAt: iso.nullable(),
  members: z.number().int(),
  contacts: z.number().int(),
  /** Campaign emails of the last 7 days (SA-01). */
  sends7d: z.number().int(),
  hardBounces7d: z.number().int(),
  unsubscribes7d: z.number().int(),
  /** Shares of the sends; null without sends. */
  bounceRate: z.number().nullable(),
  unsubscribeRate: z.number().nullable(),
  creditsAvailable: z.number(),
  lastActivityAt: iso.nullable(),
});
export type AdminWorkspace = z.infer<typeof AdminWorkspaceSchema>;
export const AdminWorkspacePageSchema = z.object({
  data: z.array(AdminWorkspaceSchema),
  nextCursor: z.string().nullable(),
});
export type AdminWorkspacePage = z.infer<typeof AdminWorkspacePageSchema>;

// ------------------------------------------------------------- credits and custom limits (SA-04)

export const CUSTOM_LIMIT_KEYS = [
  'seats',
  'businessProfiles',
  'mailboxes',
  'contactsStored',
  'activeCampaigns',
  'emailsPerMonth',
  'emailsTotal',
  'emailsPerDay',
] as const;
export type CustomLimitKey = (typeof CUSTOM_LIMIT_KEYS)[number];
export const CUSTOM_LIMIT_LABELS: Record<CustomLimitKey, string> = {
  seats: 'Seats',
  businessProfiles: 'Businesses',
  mailboxes: 'Mailboxes',
  contactsStored: 'Stored contacts',
  activeCampaigns: 'Active campaigns',
  emailsPerMonth: 'Emails per month',
  emailsTotal: 'Emails in total (trial)',
  emailsPerDay: 'Emails per day (trial)',
};

export const CustomLimitSchema = z.object({
  key: z.enum(CUSTOM_LIMIT_KEYS),
  /** null = unlimited. */
  value: z.number().int().nullable(),
  reason: z.string().nullable(),
  expiresAt: iso.nullable(),
  setAt: iso,
});
export type CustomLimit = z.infer<typeof CustomLimitSchema>;

export const AdminWorkspaceDetailSchema = AdminWorkspaceSchema.extend({
  /** What the workspace may use now, and the custom limits behind it. */
  limits: z.record(z.enum(CUSTOM_LIMIT_KEYS), z.number().nullable()),
  customLimits: z.array(CustomLimitSchema),
  creditsReserved: z.number(),
  killSwitches: z.array(KillSwitchSchema),
});
export type AdminWorkspaceDetail = z.infer<typeof AdminWorkspaceDetailSchema>;

const future = iso.refine((v) => new Date(v) > new Date(), 'Choose a date in the future.');
export const AdjustCreditsRequestSchema = z.strictObject({
  /** Whole credits: positive adds, negative removes. */
  credits: z
    .number()
    .int()
    .min(-1_000_000)
    .max(1_000_000)
    .refine((v) => v !== 0, 'Enter a number other than 0.'),
  /** Added credits only; 12 months when left out. */
  expiresAt: future.optional(),
  /** The Owner reads it in the credit history. */
  reason,
});
export type AdjustCreditsRequest = z.infer<typeof AdjustCreditsRequestSchema>;
export const AdjustCreditsResultSchema = z.object({ creditsAvailable: z.number() });
export type AdjustCreditsResult = z.infer<typeof AdjustCreditsResultSchema>;

export const SetCustomLimitRequestSchema = z.strictObject({
  value: z.number().int().min(0).max(100_000_000).nullable(),
  expiresAt: future.nullable().default(null),
  reason,
});
export type SetCustomLimitRequest = z.input<typeof SetCustomLimitRequestSchema>;
export const ReasonRequestSchema = z.strictObject({ reason });
export type ReasonRequest = z.infer<typeof ReasonRequestSchema>;

// --------------------------------------------------------------------- support access (SA-05)

export const SUPPORT_RULES = { sessionMinutes: 30, writeMinutes: 10 } as const;
export const SUPPORT_END_REASONS = ['ENDED', 'EXPIRED', 'REPLACED', 'SIGNED_OUT'] as const;
export type SupportEndReason = (typeof SUPPORT_END_REASONS)[number];

export const StartSupportRequestSchema = z.strictObject({
  workspaceId: id,
  /** The customer reads it. */
  reason: z.string().trim().min(10, 'Say why, in at least 10 characters.').max(300),
});
export type StartSupportRequest = z.infer<typeof StartSupportRequestSchema>;

/** Typing the workspace name is the second confirmation of write mode. */
export const SupportWriteRequestSchema = z.strictObject({
  workspaceName: z.string().trim().min(1, 'Type the workspace name.').max(200),
});
export type SupportWriteRequest = z.infer<typeof SupportWriteRequestSchema>;

export const SupportSessionSchema = z.object({
  id,
  workspaceId: id,
  workspaceName: z.string(),
  adminName: z.string(),
  reason: z.string(),
  startedAt: iso,
  expiresAt: iso,
  writeUntil: iso.nullable(),
  endedAt: iso.nullable(),
  endReason: z.enum(SUPPORT_END_REASONS).nullable(),
});
export type SupportSession = z.infer<typeof SupportSessionSchema>;
export const SupportSessionPageSchema = z.object({
  data: z.array(SupportSessionSchema),
  nextCursor: z.string().nullable(),
});
export type SupportSessionPage = z.infer<typeof SupportSessionPageSchema>;
export const SupportSessionQuerySchema = z.object({
  workspaceId: id.optional(),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type SupportSessionQuery = z.infer<typeof SupportSessionQuerySchema>;

// ---------------------------------------------------------------------- system health (SA-06)

export const SystemHealthSchema = z.object({
  checkedAt: iso,
  checks: z.array(
    z.object({
      name: z.enum(['database', 'valkey', 'worker']),
      ok: z.boolean(),
      detail: z.string().nullable(),
    }),
  ),
  queues: z.array(
    z.object({
      name: z.string(),
      waiting: z.number().int(),
      active: z.number().int(),
      delayed: z.number().int(),
      failed: z.number().int(),
      /** Age of the job that waits longest. */
      oldestWaitingSeconds: z.number().int().nullable(),
    }),
  ),
  /** Calls of the last 24 hours. */
  providers: z.array(
    z.object({
      provider: z.string(),
      calls: z.number().int(),
      errors: z.number().int(),
      errorRate: z.number(),
      averageMs: z.number().int(),
    }),
  ),
  /** Since midnight UTC. */
  ai: z.object({ runs: z.number().int(), failed: z.number().int(), costUsd: z.number() }),
  webhooks: z.object({ waiting: z.number().int(), failed: z.number().int() }),
});
export type SystemHealth = z.infer<typeof SystemHealthSchema>;

// ------------------------------------------------------------------- platform log (SECURITY §12)

export const PlatformAuditQuerySchema = z.object({
  action: z.enum(AUDIT_ACTION_KEYS).optional(),
  actorUserId: id.optional(),
  workspaceId: id.optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type PlatformAuditQuery = z.infer<typeof PlatformAuditQuerySchema>;

export const PlatformAuditItemSchema = z.object({
  id,
  at: iso,
  actor: z.object({ id: id.nullable(), name: z.string() }),
  action: z.string(),
  text: z.string(),
  /** The name is null once the workspace is gone. */
  workspace: z.object({ id, name: z.string().nullable() }).nullable(),
  detail: z.string().nullable(),
  requestId: z.string().nullable(),
});
export type PlatformAuditItem = z.infer<typeof PlatformAuditItemSchema>;
export const PlatformAuditPageSchema = z.object({
  data: z.array(PlatformAuditItemSchema),
  nextCursor: z.string().nullable(),
  /** For the person filter. */
  admins: z.array(z.object({ id, name: z.string() })),
});
export type PlatformAuditPage = z.infer<typeof PlatformAuditPageSchema>;
