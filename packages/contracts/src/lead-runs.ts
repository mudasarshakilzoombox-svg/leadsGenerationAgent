// Quick start and lead refill (PRD CAM-13, CAM-14, ADR-0064). A campaign lead run chains
// find leads → verify and score → enroll → write step-1 drafts for one campaign.
import { z } from 'zod';
import { DiscoveryProgressSchema, DiscoveryRunStatusSchema } from './discovery-status.js';
import type { DataCredentialSource } from './integrations.js';
import { CREDIT_COSTS_MILLI, MILLICREDITS_PER_CREDIT } from './plans.js';
import { TIERS } from './scoring.js';

const id = z.uuid();
const iso = z.iso.datetime();

/** Tiers a lead run may enroll (the same values as ENROLLMENT_TIERS in campaigns.ts). */
export const LEAD_RUN_TIERS = [...TIERS, 'UNSCORED'] as const;
export type LeadRunTier = (typeof LEAD_RUN_TIERS)[number];
const tiers = z
  .array(z.enum(LEAD_RUN_TIERS))
  .min(1, 'Pick at least one tier.')
  .max(LEAD_RUN_TIERS.length)
  .refine((t) => new Set(t).size === t.length, 'Each tier once.');

export const LEAD_RUN_KINDS = ['QUICK_START', 'REFILL'] as const;
export type LeadRunKind = (typeof LEAD_RUN_KINDS)[number];

export const LEAD_RUN_STATUSES = [
  'FINDING',
  'PREPARING',
  'ENROLLING',
  'DRAFTING',
  'DONE',
  'FAILED',
  'CANCELED',
] as const;
export type LeadRunStatus = (typeof LEAD_RUN_STATUSES)[number];
/** Statuses of a run still in progress (one per campaign at a time). */
export const OPEN_LEAD_RUN_STATUSES = [
  'FINDING',
  'PREPARING',
  'ENROLLING',
  'DRAFTING',
] as const satisfies readonly LeadRunStatus[];

export const LEAD_RUN_STAGE_LABELS: Record<(typeof OPEN_LEAD_RUN_STATUSES)[number], string> = {
  FINDING: 'Finding leads',
  PREPARING: 'Checking emails and scoring',
  ENROLLING: 'Adding leads',
  DRAFTING: 'Writing first emails',
};

/** Why a lead run ended without finishing. */
export const LEAD_RUN_FAILURE_CODES = [
  'START_FAILED',
  'DISCOVERY_FAILED',
  'DISCOVERY_CANCELED',
  'ACTOR_NO_ACCESS',
  'CAMPAIGN_UNAVAILABLE',
  'NO_CREDITS',
] as const;
export type LeadRunFailureCode = (typeof LEAD_RUN_FAILURE_CODES)[number];
export const LEAD_RUN_FAILURE_LABELS: Record<LeadRunFailureCode, string> = {
  START_FAILED: "The lead search couldn't start. Try again.",
  DISCOVERY_FAILED: 'The lead search failed. Try again later.',
  DISCOVERY_CANCELED: 'The lead search was canceled.',
  ACTOR_NO_ACCESS: 'The person who started this no longer has access to do it.',
  CAMPAIGN_UNAVAILABLE: 'The campaign was archived or deleted.',
  NO_CREDITS: 'Out of credits. Add credits, then write the first emails from the campaign.',
};

/** Quick start sizes: companies searched (5 people each by default). */
export const QUICK_START_SIZES = [25, 50, 100] as const;
export const QUICK_START_DEFAULT_TIERS = ['A', 'B'] as const satisfies readonly LeadRunTier[];
/** How long a run waits for verification and scoring before it enrolls what is ready. */
export const LEAD_RUN_PREPARING_TIMEOUT_MS = 30 * 60_000;

export const CampaignLeadRunSchema = z.object({
  id,
  kind: z.enum(LEAD_RUN_KINDS),
  status: z.enum(LEAD_RUN_STATUSES),
  tiers: z.array(z.enum(LEAD_RUN_TIERS)),
  /** Refill only: the most credits this run may use. */
  creditBudget: z.number().int().nullable(),
  found: z.number().int(),
  enrolled: z.number().int(),
  draftsQueued: z.number().int(),
  failureCode: z.enum(LEAD_RUN_FAILURE_CODES).nullable(),
  discovery: z.object({
    id,
    status: DiscoveryRunStatusSchema,
    progress: DiscoveryProgressSchema,
  }),
  createdAt: iso,
  updatedAt: iso,
  finishedAt: iso.nullable(),
});
export type CampaignLeadRun = z.infer<typeof CampaignLeadRunSchema>;

/** GET /campaigns/:id/lead-run: the campaign's latest lead run, if any. */
export const CampaignLeadRunStateSchema = z.object({ run: CampaignLeadRunSchema.nullable() });
export type CampaignLeadRunState = z.infer<typeof CampaignLeadRunStateSchema>;

// ------------------------------------------------------------------------------ costs

export interface LeadCostInput {
  /** Whose data-provider key finds the leads (ADR-0055): ours costs credits, theirs does not. */
  credentialSource: DataCredentialSource;
  /** L0 campaigns render templates at 0 credits. */
  autonomyLevel: string;
}

/** Most credits one new lead can use: discovery (our key) + verification + its step-1 draft. */
export function creditsPerLead(input: LeadCostInput): number {
  const milli =
    (input.credentialSource === 'PLATFORM' ? CREDIT_COSTS_MILLI.DISCOVERY_CONTACT : 0) +
    CREDIT_COSTS_MILLI.VERIFICATION +
    (input.autonomyLevel === 'L0' ? 0 : CREDIT_COSTS_MILLI.AI_DRAFT);
  return milli / MILLICREDITS_PER_CREDIT;
}

export interface QuickStartCredits {
  discovery: number;
  verification: number;
  drafts: number;
  total: number;
}

/** Upper bound of the credits a Quick start of `contacts` people can use (CAM-13). */
export function quickStartCredits(contacts: number, input: LeadCostInput): QuickStartCredits {
  const n = Math.max(0, Math.floor(contacts));
  const per = (milli: number) => (n * milli) / MILLICREDITS_PER_CREDIT;
  const discovery =
    input.credentialSource === 'PLATFORM' ? per(CREDIT_COSTS_MILLI.DISCOVERY_CONTACT) : 0;
  const verification = per(CREDIT_COSTS_MILLI.VERIFICATION);
  const drafts = input.autonomyLevel === 'L0' ? 0 : per(CREDIT_COSTS_MILLI.AI_DRAFT);
  return { discovery, verification, drafts, total: discovery + verification + drafts };
}

// ------------------------------------------------------------------------------ Quick start

export const QuickStartRequestSchema = z.strictObject({
  name: z.string().trim().min(1, 'Give the campaign a name.').max(120),
  businessProfileId: id,
  icpId: id,
  offeringId: id.nullable().optional(),
  /** The estimated discovery run (POST /discovery-runs) this campaign starts. */
  discoveryRunId: id,
  tiers,
  /** Required when the estimate is above the discovery confirmation threshold. */
  confirmed: z.boolean().default(false),
});
export type QuickStartRequest = z.input<typeof QuickStartRequestSchema>;

export const QuickStartResultSchema = z.object({ campaignId: id, run: CampaignLeadRunSchema });
export type QuickStartResult = z.infer<typeof QuickStartResultSchema>;

// ------------------------------------------------------------------------------ Lead refill

export const LEAD_REFILL_DEFAULT_CAP = 300;
export const LEAD_REFILL_MIN_CAP = 10;
export const LEAD_REFILL_MAX_CAP = 20_000;
/** A refill starts when fewer leads wait for their first email than this many days of sending. */
export const LEAD_REFILL_LOW_DAYS = 2;
/** One refill aims for this many days of sending. */
export const LEAD_REFILL_BATCH_DAYS = 3;
/** A refill that adds fewer new leads than this turns refill off (the ICP is nearly used up). */
export const LEAD_REFILL_MIN_NEW_LEADS = 5;

export const LeadRefillInputSchema = z.strictObject({
  enabled: z.boolean(),
  monthlyCreditCap: z
    .number()
    .int()
    .min(LEAD_REFILL_MIN_CAP, `At least ${LEAD_REFILL_MIN_CAP} credits.`)
    .max(LEAD_REFILL_MAX_CAP),
  tiers,
});
export type LeadRefillInput = z.infer<typeof LeadRefillInputSchema>;
/** PUT /campaigns/:id/lead-refill (If-Match on the campaign). */
export const UpdateLeadRefillRequestSchema = LeadRefillInputSchema;
export type UpdateLeadRefillRequest = LeadRefillInput;

/** Why refill switched itself off; a person turns it on again. */
export const LEAD_REFILL_STOP_REASONS = [
  'ICP_TAPPED',
  'ACTOR_NO_ACCESS',
  'CREDENTIAL_SOURCE_CHANGED',
  'NO_ACTIVE_ICP',
  'RUN_FAILED',
] as const;
export type LeadRefillStopReason = (typeof LEAD_REFILL_STOP_REASONS)[number];
export const LEAD_REFILL_STOP_LABELS: Record<LeadRefillStopReason, string> = {
  ICP_TAPPED: 'The last refill found almost no new leads: this ICP is nearly used up.',
  ACTOR_NO_ACCESS: 'The person who turned refill on no longer has access to find leads.',
  CREDENTIAL_SOURCE_CHANGED:
    'The data-provider key changed. Turn refill on again to accept the new costs.',
  NO_ACTIVE_ICP: "The campaign's ICP has no active version.",
  RUN_FAILED: 'The last refill failed.',
};

/** Stored in `campaigns.settings.leadRefill`. */
export const LeadRefillSettingSchema = LeadRefillInputSchema.extend({
  enabledByUserId: id.nullable(),
  /** Whose data-provider key was used when refill was turned on; a switch to ours stops it. */
  credentialSource: z.enum(['BYOK', 'PLATFORM']).nullable().default(null),
  enabledAt: iso.nullable(),
  stoppedReason: z.enum(LEAD_REFILL_STOP_REASONS).nullable(),
  stoppedAt: iso.nullable(),
});
export type LeadRefillSetting = z.infer<typeof LeadRefillSettingSchema>;

/** Lead refill as the campaign page shows it. */
export const LeadRefillViewSchema = z.object({
  enabled: z.boolean(),
  monthlyCreditCap: z.number().int(),
  tiers: z.array(z.enum(LEAD_RUN_TIERS)),
  enabledBy: z.object({ id, name: z.string().nullable() }).nullable(),
  enabledAt: iso.nullable(),
  stoppedReason: z.enum(LEAD_REFILL_STOP_REASONS).nullable(),
  stoppedAt: iso.nullable(),
  /** Credits this month's refills may use (their budgets), out of the cap. */
  creditsUsedThisMonth: z.number().int(),
  /** Most credits one new lead can use, with the current key and autonomy level. */
  creditsPerLead: z.number(),
  lastRun: CampaignLeadRunSchema.nullable(),
});
export type LeadRefillView = z.infer<typeof LeadRefillViewSchema>;
