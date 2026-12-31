// Copywriter drafts, lint, review queue and launch approval (P3.3: PRD CAM-04, CAM-05, APR-01 to
// APR-04; ADR-0017, ADR-0058).
import { z } from 'zod';
import { LimitInfoSchema } from './plan-usage.js';
import { CampaignSetupSchema, STEP_INTENTS } from './campaigns.js';
import { CAMPAIGN_STATUSES, Page } from './paging.js';
import { TIERS } from './scoring.js';

const id = z.uuid();
const iso = z.iso.datetime();

export const DRAFT_STATUSES = [
  'PENDING_GENERATION',
  'NEEDS_REVIEW',
  'APPROVED',
  'REJECTED',
  'SUPERSEDED',
  'SENT',
  'GENERATION_FAILED',
] as const;
export type DraftStatus = (typeof DRAFT_STATUSES)[number];
export const DRAFT_STATUS_LABELS: Record<DraftStatus, string> = {
  PENDING_GENERATION: 'Writing…',
  NEEDS_REVIEW: 'Needs review',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
  SUPERSEDED: 'Replaced',
  SENT: 'Sent',
  GENERATION_FAILED: "Couldn't generate",
};

export const DRAFT_ORIGINS = ['AI', 'TEMPLATE'] as const;
export type DraftOrigin = (typeof DRAFT_ORIGINS)[number];

/** Why a generation failed (the draft shows "Couldn't generate" and can be retried). */
export const DRAFT_FAILURE_LABELS: Record<string, string> = {
  GENERATION_FAILED: "Couldn't generate this draft. Try again.",
  MODEL_REFUSED: "Couldn't generate with these instructions. Try different ones.",
  INPUT_REJECTED: 'The instructions were refused by the content policy. Change them and try again.',
  AI_UNAVAILABLE: 'Drafting is unavailable right now. Try again later.',
  SUPPRESSED: 'This person is on the suppression list, so no draft was written.',
  COUNTRY_BLOCKED: "This person's country policy does not allow outreach.",
  LEAD_UNAVAILABLE: 'This lead is no longer available.',
};

export const MAX_REGENERATE_INSTRUCTION = 500;
export const MAX_BULK_APPROVE = 500;
export const MAX_LAUNCH_COMMENT = 1000;
export const MAX_DRAFT_SUBJECT = 300;
export const MAX_DRAFT_BODY = 6000;

// ------------------------------------------------------------------ lint (CAM-05)

export const LINT_SEVERITIES = ['BLOCK', 'WARN'] as const;
export const LintIssueSchema = z.object({
  code: z.string(),
  severity: z.enum(LINT_SEVERITIES),
  message: z.string(),
  excerpt: z.string().optional(),
});
export type LintIssue = z.infer<typeof LintIssueSchema>;

// ------------------------------------------------------------------ generation (CAM-04)

export const GenerateDraftsRequestSchema = z.strictObject({
  /** The step to draft; default the first step (launch preparation, CAM-04 AC3). */
  stepId: id.optional(),
});
export type GenerateDraftsRequest = z.infer<typeof GenerateDraftsRequestSchema>;

export const GenerateDraftsResultSchema = z.object({
  queued: z.number().int(),
  alreadyLive: z.number().int(),
  /** Credits the queued drafts will use at most (0 for L0 templates). */
  credits: z.number(),
});
export type GenerateDraftsResult = z.infer<typeof GenerateDraftsResultSchema>;

export const DraftSummarySchema = z.object({
  total: z.number().int(),
  byStatus: z.partialRecord(z.enum(DRAFT_STATUSES), z.number().int()),
  steps: z.array(
    z.object({
      stepId: id,
      stepOrder: z.number().int(),
      intent: z.enum(STEP_INTENTS),
      byStatus: z.partialRecord(z.enum(DRAFT_STATUSES), z.number().int()),
    }),
  ),
  /** Drafts needing review that have a blocking issue / only warnings. */
  blocking: z.number().int(),
  withWarnings: z.number().int(),
  /** Drafts needing review that pass the quality bar: no issues at all (APR-01 AC5, ADR-0064). */
  passing: z.number().int().optional(),
  /** Drafts needing review held back because the injection check fired on their inputs. */
  suspected: z.number().int().optional(),
  /** First-step drafts still to write: enrolled leads with no live step-1 draft. */
  toGenerate: z.number().int(),
  creditsPerDraft: z.number(),
  creditsAvailable: z.number(),
  /** Approved step-1 drafts needed before launch (the first day's volume, APR-03). */
  firstDayVolume: z.number().int(),
  step1Approved: z.number().int(),
  generationPaused: z.object({ reason: z.literal('OUT_OF_CREDITS'), since: iso }).nullable(),
});
export type DraftSummary = z.infer<typeof DraftSummarySchema>;

// ------------------------------------------------------------------ review queue (APR-01)

export const DRAFT_ISSUE_FILTERS = ['blocking', 'warnings', 'clean'] as const;
export const DraftQuerySchema = z.object({
  status: z.enum(DRAFT_STATUSES).default('NEEDS_REVIEW'),
  stepId: id.optional(),
  tier: z.enum([...TIERS, 'UNSCORED']).optional(),
  issues: z.enum(DRAFT_ISSUE_FILTERS).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(512).optional(),
});
export type DraftQuery = z.infer<typeof DraftQuerySchema>;

const person = z.object({ id, name: z.string().nullable() });

export const DraftListItemSchema = z.object({
  id,
  status: z.enum(DRAFT_STATUSES),
  origin: z.enum(DRAFT_ORIGINS),
  version: z.number().int(),
  subject: z.string(),
  preview: z.string(),
  hasBlockingIssues: z.boolean(),
  blockingCount: z.number().int(),
  warningCount: z.number().int(),
  failureCode: z.string().nullable(),
  step: z.object({ id, stepOrder: z.number().int(), intent: z.enum(STEP_INTENTS) }),
  lead: z.object({ id, tier: z.string().nullable(), score: z.number().int().nullable() }),
  contact: z.object({
    id,
    fullName: z.string().nullable(),
    title: z.string().nullable(),
    companyName: z.string().nullable(),
  }),
  rowVersion: z.number().int(),
  updatedAt: iso,
});
export type DraftListItem = z.infer<typeof DraftListItemSchema>;
export const DraftPageSchema = Page(DraftListItemSchema);
export type DraftPage = z.infer<typeof DraftPageSchema>;

export const DraftDetailSchema = DraftListItemSchema.extend({
  bodyText: z.string(),
  lintIssues: z.array(LintIssueSchema),
  /** The facts the draft used, with their sources (CAM-04 AC2). */
  factsUsed: z.array(
    z.object({
      id,
      statement: z.string(),
      sourceUrl: z.string(),
      sourceTitle: z.string().nullable(),
    }),
  ),
  instructions: z.string().nullable(),
  contact: DraftListItemSchema.shape.contact.extend({ email: z.string().nullable() }),
  editedBy: person.nullable(),
  editedAt: iso.nullable(),
  approvedBy: person.nullable(),
  approvedAt: iso.nullable(),
  campaign: z.object({
    id,
    name: z.string(),
    status: z.enum(CAMPAIGN_STATUSES),
    createdByUserId: id.nullable(),
  }),
});
export type DraftDetail = z.infer<typeof DraftDetailSchema>;

export const EditDraftRequestSchema = z.strictObject({
  subject: z.string().trim().min(1, 'Add a subject line.').max(MAX_DRAFT_SUBJECT),
  bodyText: z.string().trim().min(1, 'Add the email text.').max(MAX_DRAFT_BODY),
  /** Save and approve in one step: the edit becomes the approved version (APR-01 AC3). */
  approve: z.boolean().default(false),
});
export type EditDraftRequest = z.infer<typeof EditDraftRequestSchema>;

export const RegenerateDraftRequestSchema = z.strictObject({
  instructions: z.string().trim().max(MAX_REGENERATE_INSTRUCTION).nullable().optional(),
});
export type RegenerateDraftRequest = z.infer<typeof RegenerateDraftRequestSchema>;

export const BulkApproveRequestSchema = z.strictObject({
  ids: z.array(id).min(1).max(MAX_BULK_APPROVE),
});
export type BulkApproveRequest = z.infer<typeof BulkApproveRequestSchema>;

export const DRAFT_BULK_SKIP_REASONS = [
  'BLOCKING_ISSUES',
  'NOT_REVIEWABLE',
  'NOT_FOUND',
  'NOT_CAMPAIGN_OWNER',
] as const;
export const BulkApproveResultSchema = z.object({
  approved: z.number().int(),
  skipped: z.array(z.object({ id, reason: z.enum(DRAFT_BULK_SKIP_REASONS) })),
});
export type BulkApproveResult = z.infer<typeof BulkApproveResultSchema>;

/** "Approve all that pass" (APR-01 AC5, ADR-0064): at most this many drafts per request. */
export const MAX_APPROVE_PASSING = 5000;

export const ApprovePassingRequestSchema = z.strictObject({
  /** Only this step's drafts; all steps when omitted. */
  stepId: id.optional(),
  /** The count the user saw and confirmed; a much larger count now asks again (409). */
  expectedCount: z.number().int().min(1).max(MAX_APPROVE_PASSING),
});
export type ApprovePassingRequest = z.infer<typeof ApprovePassingRequestSchema>;

export const ApprovePassingResultSchema = z.object({
  approved: z.number().int(),
  /** Passing drafts left after the per-request limit. */
  remaining: z.number().int(),
  /** Drafts needing review that stay for a person to check. */
  excluded: z.object({
    warnings: z.number().int(),
    blocking: z.number().int(),
    suspected: z.number().int(),
  }),
});
export type ApprovePassingResult = z.infer<typeof ApprovePassingResultSchema>;

// ------------------------------------------------------------------ launch checks (APR-03)

export const LAUNCH_CHECK_IDS = [
  'PHYSICAL_ADDRESS',
  'PRIVACY_NOTICE',
  'WORKSPACE_STANDING',
  'LEADS',
  'SEQUENCE',
  'TEMPLATES',
  'SENDERS',
  'HEALTHY_MAILBOX',
  'DNS_AUTH',
  'STEP1_DRAFTS',
  'CREDITS',
  'ACTIVE_CAMPAIGN_LIMIT',
] as const;
export type LaunchCheckId = (typeof LAUNCH_CHECK_IDS)[number];
export const LAUNCH_CHECK_LABELS: Record<LaunchCheckId, string> = {
  PHYSICAL_ADDRESS: 'Company postal address',
  PRIVACY_NOTICE: 'Privacy notice link',
  WORKSPACE_STANDING: 'Workspace in good standing',
  LEADS: 'Leads enrolled',
  SEQUENCE: 'Email sequence',
  TEMPLATES: 'Step templates (manual mode)',
  SENDERS: 'Sender mailboxes',
  HEALTHY_MAILBOX: 'A healthy mailbox',
  DNS_AUTH: 'Domain records (SPF, DKIM, DMARC)',
  STEP1_DRAFTS: 'First emails approved',
  CREDITS: 'Credits for follow-up drafts',
  ACTIVE_CAMPAIGN_LIMIT: 'Active campaigns in your plan',
};

/** Where a failed check is fixed; the web maps each target to a route (APR-03 AC2). */
export const LAUNCH_FIX_TARGETS = [
  'workspace-settings',
  'billing',
  'channels',
  'campaign-leads',
  'campaign-senders',
  'campaign-sequence',
  'campaign-review',
  'campaigns',
] as const;

export const LaunchCheckSchema = z.object({
  id: z.enum(LAUNCH_CHECK_IDS),
  status: z.enum(['PASS', 'FAIL', 'WARN']),
  /** A failed blocking check disables Launch and Submit (APR-03 AC2). */
  blocking: z.boolean(),
  detail: z.string().nullable(),
  fix: z.enum(LAUNCH_FIX_TARGETS).nullable(),
  /** A plan limit that failed the check: the screen shows how to get more (ADR-0070). */
  limit: LimitInfoSchema.optional(),
});
export type LaunchCheck = z.infer<typeof LaunchCheckSchema>;

export const LaunchChecksSchema = z.object({
  ready: z.boolean(),
  checks: z.array(LaunchCheckSchema),
  checkedAt: iso,
});
export type LaunchChecks = z.infer<typeof LaunchChecksSchema>;

export const LaunchResultSchema = z.object({
  campaign: CampaignSetupSchema,
  /** Who was asked to approve (Submit for approval): "Sent for approval to {approvers}". */
  approvers: z.array(z.string()).optional(),
});
export type LaunchResult = z.infer<typeof LaunchResultSchema>;

// ------------------------------------------------------------------ launch approval (APR-04)

export const APPROVAL_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELED'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const ApprovalQuerySchema = z.object({
  status: z.enum(APPROVAL_STATUSES).default('PENDING'),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(512).optional(),
});
export type ApprovalQuery = z.infer<typeof ApprovalQuerySchema>;

export const ApprovalItemSchema = z.object({
  id,
  status: z.enum(APPROVAL_STATUSES),
  comment: z.string().nullable(),
  campaign: z.object({
    id,
    name: z.string(),
    status: z.enum(CAMPAIGN_STATUSES),
    businessProfileName: z.string(),
    enrolled: z.number().int(),
    steps: z.number().int(),
    senders: z.number().int(),
    startAt: iso.nullable(),
  }),
  requestedBy: person.nullable(),
  decidedBy: person.nullable(),
  /** The launch checks when it was submitted. */
  checks: z.array(LaunchCheckSchema),
  createdAt: iso,
  decidedAt: iso.nullable(),
});
export type ApprovalItem = z.infer<typeof ApprovalItemSchema>;
export const ApprovalPageSchema = Page(ApprovalItemSchema);
export type ApprovalPage = z.infer<typeof ApprovalPageSchema>;

export const RejectLaunchRequestSchema = z.strictObject({
  comment: z.string().trim().min(1, 'Say what needs to change.').max(MAX_LAUNCH_COMMENT),
});
export type RejectLaunchRequest = z.infer<typeof RejectLaunchRequestSchema>;

/** Problem `reason` values of the draft and launch routes (ADR-0058). */
export const DRAFT_ERROR_REASONS = [
  'BLOCKING_ISSUES',
  'FOOTER_INCOMPLETE',
  'NOT_CAMPAIGN_OWNER',
  'DRAFT_NOT_REVIEWABLE',
  'TEMPLATE_MISSING',
  'NOTHING_TO_GENERATE',
  'LAUNCH_CHECKS_FAILED',
  'APPROVAL_STALE',
  'SELF_APPROVAL',
  'APPROVAL_NOT_PENDING',
  'PASSING_COUNT_CHANGED',
] as const;
