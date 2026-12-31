// Campaign model (P3.2: CAM-01 wizard, CAM-02 enrollment, CAM-03 sequence, CAM-06 schedule,
// CAM-07 rotation; ADR-0057). Drafts, lint and launch approval are in drafts.ts (P3.3, ADR-0058).
import { z } from 'zod';
import { TimezoneSchema } from './timezone.js';
import { CAMPAIGN_STATUSES, Page } from './paging.js';
import { LeadRefillViewSchema } from './lead-runs.js';
import { TIERS } from './scoring.js';
import { SendWindowSchema } from './send-window.js';

const id = z.uuid();
const iso = z.iso.datetime();

export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const RECIPIENT_STATUSES = [
  'PENDING',
  'ACTIVE',
  'PAUSED',
  'REPLIED',
  'BOUNCED',
  'UNSUBSCRIBED',
  'COMPLETED',
  'STOPPED',
] as const;
export type RecipientStatus = (typeof RECIPIENT_STATUSES)[number];

/** Why a campaign is paused (DATABASE_DESIGN §4.7). Only these auto-resume: see ADR-0062. */
export const CAMPAIGN_PAUSE_REASONS = [
  'MANUAL',
  'BOUNCE_THRESHOLD',
  'OUT_OF_CREDITS',
  'EMAIL_LIMIT_REACHED',
  'NO_HEALTHY_MAILBOX',
  'WORKSPACE_SUSPENDED',
  'PAST_DUE',
] as const;
export type CampaignPauseReason = (typeof CAMPAIGN_PAUSE_REASONS)[number];
export const CAMPAIGN_PAUSE_REASON_LABELS: Record<CampaignPauseReason, string> = {
  MANUAL: 'Paused by a teammate',
  BOUNCE_THRESHOLD: 'Paused: too many bounces',
  OUT_OF_CREDITS: 'Paused: out of credits',
  EMAIL_LIMIT_REACHED: 'Paused: email limit reached',
  NO_HEALTHY_MAILBOX: 'Paused: no healthy mailbox',
  WORKSPACE_SUSPENDED: 'Paused: sending suspended',
  PAST_DUE: 'Paused: plan not paid',
};
/** What to do about each pause (SND-07). Shown on the campaign and in the auto-pause email. */
export const CAMPAIGN_PAUSE_REASON_TEXT: Record<CampaignPauseReason, string> = {
  MANUAL: 'Nothing is sent until someone resumes the campaign.',
  BOUNCE_THRESHOLD:
    'More than 3% of recent emails hard-bounced. Verify the remaining leads and remove bad ones, then an Owner or Admin can resume it.',
  OUT_OF_CREDITS: 'Add credits to continue.',
  EMAIL_LIMIT_REACHED:
    "The workspace reached its plan's email limit. Sending resumes automatically when the limit resets.",
  NO_HEALTHY_MAILBOX: 'Reconnect or resume a sender mailbox, then resume the campaign.',
  WORKSPACE_SUSPENDED:
    'Sending is suspended for this workspace. It resumes automatically when the suspension is lifted.',
  PAST_DUE:
    'The workspace has no paid plan right now. Sending resumes automatically once the plan is paid.',
};
/** Pause reasons that end by themselves (ADR-0062); the others need a person to resume. */
export const AUTO_RESUMING_PAUSE_REASONS = [
  'EMAIL_LIMIT_REACHED',
  'WORKSPACE_SUSPENDED',
  'PAST_DUE',
] as const satisfies readonly CampaignPauseReason[];

/** Most leads one stop request may name (SND-07). */
export const MAX_ENROLLMENT_STOP = 500;

export const STEP_INTENTS = ['INTRO', 'FOLLOW_UP', 'VALUE_ADD', 'SOCIAL_PROOF', 'BREAKUP'] as const;
export type StepIntent = (typeof STEP_INTENTS)[number];
export const STEP_INTENT_LABELS: Record<StepIntent, string> = {
  INTRO: 'Intro',
  FOLLOW_UP: 'Follow-up',
  VALUE_ADD: 'Value add',
  SOCIAL_PROOF: 'Social proof',
  BREAKUP: 'Break-up',
};

export const THREAD_MODES = ['NEW_THREAD', 'REPLY_IN_THREAD'] as const;
export type ThreadMode = (typeof THREAD_MODES)[number];

/** Email steps only (owner decision 2026-12-07); manual task steps arrive with CAM-09. */
export const STEP_TYPES = ['EMAIL'] as const;

export const TIMEZONE_MODES = ['RECIPIENT', 'FIXED'] as const;
export type TimezoneMode = (typeof TIMEZONE_MODES)[number];

export const CAMPAIGN_AUTONOMY_LEVELS = ['L0', 'L1', 'L2', 'L3'] as const;
export type CampaignAutonomyLevel = (typeof CAMPAIGN_AUTONOMY_LEVELS)[number];
export const AUTONOMY_LABELS: Record<CampaignAutonomyLevel, string> = {
  L0: 'Manual: you write every email',
  L1: 'Approve every email',
  L2: 'Approve the first emails, then auto-send',
  L3: 'Fully automatic',
};

/** PRD CAM-03 AC1: at most 6 steps. */
export const MAX_SEQUENCE_STEPS = 6;
export const MAX_STEP_DELAY_DAYS = 30;
export const MAX_STEP_INSTRUCTIONS = 1000;
/** L0 step templates (APR-02 AC1, ADR-0058): merge fields are filled per lead. */
export const MAX_TEMPLATE_SUBJECT = 150;
export const MAX_TEMPLATE_BODY = 5000;
/** Merge fields an L0 template may use; anything else stays visible and blocks approval. */
export const MERGE_FIELDS = [
  'firstName',
  'companyName',
  'title',
  'industry',
  'senderName',
  /** Campaign link, else the sender's personal link, else the workspace's (MTG-01, ADR-0067). */
  'bookingLink',
] as const;
export type MergeField = (typeof MERGE_FIELDS)[number];
export const MAX_MAILBOX_WEIGHT = 10;
export const MAX_CAMPAIGN_DAILY_CAP = 10_000;
/** Contacts considered by one enrollment request (ADR-0057). */
export const MAX_ENROLLMENT_SOURCE = 10_000;

/** Statuses whose campaigns accept new leads (CAM-02 AC3); used by "Add to campaign". */
export const ENROLLABLE_CAMPAIGN_STATUSES = [
  'DRAFT',
  'PENDING_APPROVAL',
  'SCHEDULED',
  'ACTIVE',
  'PAUSED',
] as const satisfies readonly CampaignStatus[];

// ------------------------------------------------------------------------------ requests

const name = z.string().trim().min(1, 'Give the campaign a name.').max(120);

export const CreateCampaignRequestSchema = z.strictObject({
  name,
  businessProfileId: id,
  icpId: id,
  offeringId: id.nullable().optional(),
});
export type CreateCampaignRequest = z.infer<typeof CreateCampaignRequestSchema>;

export const CampaignMailboxInputSchema = z.strictObject({
  inboxConnectionId: id,
  weight: z.number().int().min(1).max(MAX_MAILBOX_WEIGHT).default(1),
});
export type CampaignMailboxInput = z.infer<typeof CampaignMailboxInputSchema>;

/** PATCH /campaigns/:id (If-Match). Absent = unchanged, null = clear. */
export const UpdateCampaignRequestSchema = z
  .strictObject({
    name: name.optional(),
    businessProfileId: id.optional(),
    icpId: id.optional(),
    offeringId: id.nullable().optional(),
    autonomyLevel: z.enum(CAMPAIGN_AUTONOMY_LEVELS).optional(),
    timezoneMode: z.enum(TIMEZONE_MODES).optional(),
    timezone: TimezoneSchema.nullable().optional(),
    sendWindow: SendWindowSchema.optional(),
    startAt: iso.nullable().optional(),
    dailyCap: z.number().int().min(1).max(MAX_CAMPAIGN_DAILY_CAP).nullable().optional(),
    allowCatchAll: z.boolean().optional(),
    /** The full set of sender mailboxes (replaces the previous set). */
    mailboxes: z
      .array(CampaignMailboxInputSchema)
      .max(40)
      .refine(
        (m) => new Set(m.map((x) => x.inboxConnectionId)).size === m.length,
        'Each mailbox once.',
      )
      .optional(),
  })
  .refine((b) => Object.values(b).some((v) => v !== undefined), { message: 'Nothing to update.' });
export type UpdateCampaignRequest = z.infer<typeof UpdateCampaignRequestSchema>;

export const CampaignStepInputSchema = z.strictObject({
  /** An existing step to keep (its drafts and stats stay attached); absent = a new step. */
  id: id.optional(),
  type: z.enum(STEP_TYPES).default('EMAIL'),
  intent: z.enum(STEP_INTENTS),
  delayDays: z.number().int().min(0).max(MAX_STEP_DELAY_DAYS),
  businessDaysOnly: z.boolean().default(true),
  threadMode: z.enum(THREAD_MODES),
  aiInstructions: z.string().trim().max(MAX_STEP_INSTRUCTIONS).nullable().optional(),
  subjectTemplate: z.string().trim().max(MAX_TEMPLATE_SUBJECT).nullable().optional(),
  bodyTemplate: z.string().trim().max(MAX_TEMPLATE_BODY).nullable().optional(),
});
export type CampaignStepInput = z.infer<typeof CampaignStepInputSchema>;

/** PUT /campaigns/:id/steps (If-Match on the campaign): the whole sequence, in order. */
export const ReplaceSequenceRequestSchema = z.strictObject({
  steps: z
    .array(CampaignStepInputSchema)
    .min(1, 'Add at least one step.')
    .max(MAX_SEQUENCE_STEPS, `At most ${MAX_SEQUENCE_STEPS} steps.`)
    .superRefine((steps, ctx) => {
      const first = steps[0];
      if (first && first.delayDays !== 0) {
        ctx.addIssue({
          code: 'custom',
          path: [0, 'delayDays'],
          message: 'The first email goes out on day 0.',
        });
      }
      if (first && first.threadMode !== 'NEW_THREAD') {
        ctx.addIssue({
          code: 'custom',
          path: [0, 'threadMode'],
          message: 'The first email starts a new thread.',
        });
      }
      const ids = steps.flatMap((s) => (s.id ? [s.id] : []));
      if (new Set(ids).size !== ids.length) {
        ctx.addIssue({ code: 'custom', message: 'Each step once.' });
      }
    }),
});
export type ReplaceSequenceRequest = z.infer<typeof ReplaceSequenceRequestSchema>;

export const ENROLLMENT_TIERS = [...TIERS, 'UNSCORED'] as const;
export type EnrollmentTier = (typeof ENROLLMENT_TIERS)[number];

/** Where enrolled leads come from (CAM-01 step 2). "Saved filter" is deferred (ADR-0057). */
export const EnrollmentSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('list'), leadListId: id }),
  z.strictObject({
    kind: z.literal('tiers'),
    tiers: z
      .array(z.enum(ENROLLMENT_TIERS))
      .min(1, 'Pick at least one tier.')
      .refine((t) => new Set(t).size === t.length, 'Each tier once.'),
  }),
  /** The leads one discovery run added (Quick start and lead refill, ADR-0064). */
  z.strictObject({
    kind: z.literal('discoveryRun'),
    discoveryRunId: id,
    tiers: z
      .array(z.enum(ENROLLMENT_TIERS))
      .min(1, 'Pick at least one tier.')
      .refine((t) => new Set(t).size === t.length, 'Each tier once.'),
  }),
  z.strictObject({
    kind: z.literal('contacts'),
    contactIds: z
      .array(id)
      .min(1)
      .max(500)
      .refine((c) => new Set(c).size === c.length, 'Each contact once.'),
  }),
]);
export type EnrollmentSource = z.infer<typeof EnrollmentSourceSchema>;

export const EnrollmentRequestSchema = z.strictObject({ source: EnrollmentSourceSchema });
export type EnrollmentRequest = z.infer<typeof EnrollmentRequestSchema>;

export const RemoveEnrollmentsRequestSchema = z.strictObject({
  enrollmentIds: z.array(id).min(1).max(500),
});
export type RemoveEnrollmentsRequest = z.infer<typeof RemoveEnrollmentsRequestSchema>;

/** POST /campaigns/:id/enrollments/stop (SND-07): stop live leads by hand. */
export const StopEnrollmentsRequestSchema = z.strictObject({
  enrollmentIds: z.array(id).min(1).max(MAX_ENROLLMENT_STOP),
});
export type StopEnrollmentsRequest = z.infer<typeof StopEnrollmentsRequestSchema>;
export const StopEnrollmentsResultSchema = z.object({
  updated: z.number().int(),
  skipped: z.number().int(),
});
export type StopEnrollmentsResult = z.infer<typeof StopEnrollmentsResultSchema>;

// ------------------------------------------------------------------------------ enrollment rules

/** CAM-02 AC2: why a contact was not enrolled. Checked in this order; the first match counts. */
export const ENROLLMENT_SKIP_REASONS = [
  'ALREADY_ENROLLED',
  'CONTACT_UNAVAILABLE',
  'COMPANY_EXCLUDED',
  'SUPPRESSED',
  'NO_EMAIL',
  'NOT_VERIFIED',
  'EMAIL_NOT_VALID',
  'DISQUALIFIED',
  'NOT_INTERESTED',
  'COUNTRY_BLOCKED',
  'COUNTRY_NEEDS_ATTESTATION',
  'NO_LEAD',
  'IN_ANOTHER_CAMPAIGN',
] as const;
export type EnrollmentSkipReason = (typeof ENROLLMENT_SKIP_REASONS)[number];

export const ENROLLMENT_SKIP_LABELS: Record<EnrollmentSkipReason, string> = {
  ALREADY_ENROLLED: 'Already in this campaign',
  CONTACT_UNAVAILABLE: 'Deleted or marked do not contact',
  COMPANY_EXCLUDED: 'Company excluded',
  SUPPRESSED: 'On the suppression list',
  NO_EMAIL: 'No email address',
  NOT_VERIFIED: 'Email not verified yet',
  EMAIL_NOT_VALID: 'Email not valid',
  DISQUALIFIED: 'Disqualified',
  NOT_INTERESTED: 'Said they are not interested',
  COUNTRY_BLOCKED: 'Country blocked',
  COUNTRY_NEEDS_ATTESTATION: 'Country needs an attestation',
  NO_LEAD: 'Not a lead for this ICP',
  IN_ANOTHER_CAMPAIGN: 'In another campaign',
};

const SkippedSchema = z.partialRecord(z.enum(ENROLLMENT_SKIP_REASONS), z.number().int().min(0));

export const EnrollmentPreviewSchema = z.object({
  /** Contacts the source holds (capped at MAX_ENROLLMENT_SOURCE). */
  total: z.number().int(),
  eligible: z.number().int(),
  skipped: SkippedSchema,
  /** True when the source held more contacts than one request considers. */
  truncated: z.boolean(),
});
export type EnrollmentPreview = z.infer<typeof EnrollmentPreviewSchema>;

export const EnrollmentResultSchema = z.object({
  enrolled: z.number().int(),
  leadsCreated: z.number().int(),
  skipped: SkippedSchema,
  truncated: z.boolean(),
});
export type EnrollmentResult = z.infer<typeof EnrollmentResultSchema>;

// ------------------------------------------------------------------------------ read models

export const CampaignEditableSchema = z.object({
  settings: z.boolean(),
  basics: z.boolean(),
  config: z.boolean(),
  addLeads: z.boolean(),
  removeLeads: z.boolean(),
});
export type CampaignEditableFlags = z.infer<typeof CampaignEditableSchema>;

export const CampaignStepSchema = z.object({
  id,
  stepOrder: z.number().int(),
  type: z.string(),
  intent: z.enum(STEP_INTENTS),
  delayDays: z.number().int(),
  businessDaysOnly: z.boolean(),
  threadMode: z.enum(THREAD_MODES),
  aiInstructions: z.string().nullable(),
  subjectTemplate: z.string().nullable(),
  bodyTemplate: z.string().nullable(),
});
export type CampaignStep = z.infer<typeof CampaignStepSchema>;

export const CampaignSenderSchema = z.object({
  inboxConnectionId: id,
  emailAddress: z.string(),
  displayName: z.string().nullable(),
  status: z.string(),
  ownerUserId: id.nullable(),
  weight: z.number().int(),
  /** Today's effective limit (ramp-up and the mailbox's daily limit). */
  dailyLimit: z.number().int(),
  rampingUp: z.boolean(),
});
export type CampaignSender = z.infer<typeof CampaignSenderSchema>;

/** GET /campaigns/:id/setup: everything the wizard edits, with `rowVersion` (and an ETag). */
export const CampaignSetupSchema = z.object({
  id,
  name: z.string(),
  status: z.enum(CAMPAIGN_STATUSES),
  businessProfile: z.object({ id, name: z.string() }),
  icp: z.object({ id, name: z.string(), status: z.string() }),
  offering: z.object({ id, name: z.string() }).nullable(),
  autonomyLevel: z.enum(CAMPAIGN_AUTONOMY_LEVELS),
  /** Autonomy levels the workspace plan allows (PRD §8). */
  allowedAutonomy: z.array(z.enum(CAMPAIGN_AUTONOMY_LEVELS)),
  timezoneMode: z.enum(TIMEZONE_MODES),
  timezone: z.string().nullable(),
  /** Fallback when a recipient's time zone is unknown: the workspace time zone. */
  workspaceTimezone: z.string(),
  sendWindow: z.object({
    days: z.array(z.number().int()),
    start: z.string(),
    end: z.string(),
  }),
  startAt: iso.nullable(),
  dailyCap: z.number().int().nullable(),
  allowCatchAll: z.boolean(),
  steps: z.array(CampaignStepSchema),
  mailboxes: z.array(CampaignSenderSchema),
  /** Combined daily capacity of the senders, capped by the campaign daily cap (CAM-06/07). */
  dailyCapacity: z.number().int(),
  enrollments: z.object({
    total: z.number().int(),
    byStatus: z.partialRecord(z.enum(RECIPIENT_STATUSES), z.number().int()),
  }),
  editable: CampaignEditableSchema,
  /** The latest launch request (APR-04): a rejection comment is shown in the wizard. */
  approval: z
    .object({
      id,
      status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELED']),
      comment: z.string().nullable(),
      requestedBy: z.object({ id, name: z.string().nullable() }).nullable(),
      decidedBy: z.object({ id, name: z.string().nullable() }).nullable(),
      createdAt: iso,
      decidedAt: iso.nullable(),
    })
    .nullable(),
  /** Draft generation stopped for lack of credits (CAM-04 AC4), even while the campaign is a Draft. */
  generationPaused: z.object({ reason: z.literal('OUT_OF_CREDITS'), since: iso }).nullable(),
  /** Why a Paused campaign is paused (SND-06/07, ADR-0062); null otherwise. */
  pausedReason: z.enum(CAMPAIGN_PAUSE_REASONS).nullable().optional(),
  /** Lead refill setting and its last run (CAM-14, ADR-0064). */
  leadRefill: LeadRefillViewSchema.optional(),
  launchedAt: iso.nullable(),
  approvedAt: iso.nullable(),
  createdByUserId: id.nullable(),
  rowVersion: z.number().int().min(1),
  createdAt: iso,
  updatedAt: iso,
});
export type CampaignSetup = z.infer<typeof CampaignSetupSchema>;

export const CampaignEnrollmentQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(512).optional(),
});
export const CampaignEnrollmentItemSchema = z.object({
  id,
  status: z.enum(RECIPIENT_STATUSES),
  enrolledAt: iso,
  contact: z.object({
    id,
    fullName: z.string().nullable(),
    email: z.string().nullable(),
    title: z.string().nullable(),
    companyName: z.string().nullable(),
  }),
  lead: z.object({ id, tier: z.string().nullable(), score: z.number().int().nullable() }),
  mailbox: z.object({ id, emailAddress: z.string() }).nullable(),
  /** Steps sent so far and when the last one went out (SND-07: only untouched leads can be removed). */
  stepsSent: z.number().int().optional(),
  lastSentAt: iso.nullable().optional(),
  /** Why the lead ended (`manual_stop`, `unsubscribed`, ...) or what last held it (a SendPolicy code). */
  stopReason: z.string().nullable().optional(),
  lastBlockReason: z.string().nullable().optional(),
  /** Set while an out-of-office reply pauses the lead: its return date (SND-04, ADR-0063). */
  pausedUntil: iso.nullable().optional(),
});
export type CampaignEnrollmentItem = z.infer<typeof CampaignEnrollmentItemSchema>;
export const CampaignEnrollmentPageSchema = Page(CampaignEnrollmentItemSchema);
export type CampaignEnrollmentPage = z.infer<typeof CampaignEnrollmentPageSchema>;
