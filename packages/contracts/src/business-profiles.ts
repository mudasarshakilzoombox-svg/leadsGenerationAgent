import { z } from 'zod';

/**
 * Business profiles and website analysis (PRD BIZ-01 to BIZ-03, ADR-0041). A business profile is
 * a "project" in the shell (ADR-0036).
 */

const trimmed = (max: number) => z.string().trim().min(1).max(max);

export const BUSINESS_PROFILE_STATUS_VALUES = ['DRAFT', 'ANALYZING', 'READY', 'FAILED'] as const;
export const BusinessProfileStatusSchema = z.enum(BUSINESS_PROFILE_STATUS_VALUES);

export const ANALYSIS_STATUS_VALUES = [
  'QUEUED',
  'CRAWLING',
  'EXTRACTING',
  'COMPLETED',
  'FAILED',
  'CANCELED',
] as const;
export const AnalysisStatusSchema = z.enum(ANALYSIS_STATUS_VALUES);
export type AnalysisStatus = z.infer<typeof AnalysisStatusSchema>;

/** Progress view steps (PRD §9: Reading site → Understanding business → Done). */
export const ANALYSIS_STEP_VALUES = [
  'queued',
  'reading',
  'understanding',
  'done',
  'failed',
  'canceled',
] as const;
export const AnalysisStepSchema = z.enum(ANALYSIS_STEP_VALUES);
export type AnalysisStep = z.infer<typeof AnalysisStepSchema>;

/** Recovery options after a failed analysis (BIZ-02 AC3). */
export const AnalysisRecoveryOptionSchema = z.enum(['retry', 'manual', 'paste']);

/** Pasted text about the business: the fallback when the site cannot be read. */
export const PASTED_TEXT_MIN = 200;
export const PASTED_TEXT_MAX = 50_000;

/** A website as typed by the user: "acme.com" is accepted and read as https://acme.com. */
export const WebsiteInputSchema = z
  .string()
  .trim()
  .min(4, 'Enter your website address.')
  .max(2048)
  .refine((value) => !/\s/.test(value), 'A website address has no spaces.');

export const CreateBusinessProfileRequestSchema = z.strictObject({
  name: trimmed(120),
  websiteUrl: WebsiteInputSchema,
  /** false = enter the details manually (no analysis). */
  analyze: z.boolean().default(true),
});
export type CreateBusinessProfileRequest = z.input<typeof CreateBusinessProfileRequestSchema>;

export const AnalyzeBusinessProfileRequestSchema = z.strictObject({
  pastedText: z
    .string()
    .trim()
    .min(PASTED_TEXT_MIN, `Paste at least ${PASTED_TEXT_MIN} characters about the business.`)
    .max(PASTED_TEXT_MAX)
    .optional(),
});
export type AnalyzeBusinessProfileRequest = z.infer<typeof AnalyzeBusinessProfileRequestSchema>;

export const PROOF_POINT_KIND_VALUES = [
  'metric',
  'customer',
  'testimonial',
  'award',
  'certification',
  'other',
] as const;

export const ProofPointSchema = z.strictObject({
  text: trimmed(300),
  kind: z.enum(PROOF_POINT_KIND_VALUES),
  /** The page it was found on; null for a proof point the user added. */
  sourceUrl: z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .nullable(),
  /** Not found in the cited page (AIC-OUT-15): shown for review. */
  unverified: z.boolean().optional(),
});
export type ProofPoint = z.infer<typeof ProofPointSchema>;

export const ToneOfVoiceSchema = z.strictObject({
  description: z.string().trim().max(300),
  traits: z.array(trimmed(40)).max(6),
});

const list = (max: number, len: number) => z.array(trimmed(len)).max(max);

/** The fields a user reviews and edits (BIZ-03). Editing one marks it "edited". */
export const EDITABLE_PROFILE_FIELDS = [
  'summary',
  'valueProposition',
  'industriesServed',
  'targetMarkets',
  'differentiators',
  'proofPoints',
  'toneOfVoice',
] as const;
export const EditableProfileFieldSchema = z.enum(EDITABLE_PROFILE_FIELDS);
export type EditableProfileField = z.infer<typeof EditableProfileFieldSchema>;

/** BIZ-05: user-set brand voice (the tone lives with the reviewed fields as `toneOfVoice`). */
export const BrandVoiceSchema = z.strictObject({
  /** Words and phrases drafts must not use (15 §AIC-OUT-09 `bannedPhrases`). */
  avoidPhrases: z.array(trimmed(80)).max(50),
  preferredCta: z.string().trim().max(200).nullable(),
  signature: z.string().trim().max(1000).nullable(),
});
export type BrandVoice = z.infer<typeof BrandVoiceSchema>;

export const UpdateBusinessProfileRequestSchema = z
  .strictObject({
    name: trimmed(120),
    brandVoice: BrandVoiceSchema.partial(),
    summary: z.string().trim().max(800).nullable(),
    valueProposition: z.string().trim().max(400).nullable(),
    industriesServed: list(20, 80),
    targetMarkets: list(20, 120),
    differentiators: list(12, 200),
    proofPoints: z.array(ProofPointSchema.omit({ unverified: true })).max(20),
    toneOfVoice: ToneOfVoiceSchema.nullable(),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Change at least one field.');
export type UpdateBusinessProfileRequest = z.infer<typeof UpdateBusinessProfileRequestSchema>;

export const OfferingTypeSchema = z.enum(['PRODUCT', 'SERVICE']);

export const OfferingSummarySchema = z.object({
  id: z.uuid(),
  type: OfferingTypeSchema,
  name: z.string(),
  description: z.string().nullable(),
  keyFeatures: z.array(z.string()),
  useCases: z.array(z.string()),
  pricingNotes: z.string().nullable(),
  /** "Ideal buyer notes" (BIZ-04 AC1). */
  targetCustomerNotes: z.string().nullable(),
  origin: z.enum(['AI', 'USER']),
  archived: z.boolean(),
  sortOrder: z.int(),
  /** The latest analysis could not find this offering's name in the page it cited. */
  unverified: z.boolean(),
});
export type OfferingSummary = z.infer<typeof OfferingSummarySchema>;

/** Most active offerings a profile may hold. */
export const MAX_ACTIVE_OFFERINGS = 30;

const optionalText = (max: number) => z.string().trim().max(max).nullable();

/** BIZ-04 AC1: name, type, description, key features, use cases, ideal buyer notes. */
export const CreateOfferingRequestSchema = z.strictObject({
  name: trimmed(120),
  type: OfferingTypeSchema,
  description: optionalText(600).default(null),
  keyFeatures: list(8, 160).default([]),
  useCases: list(6, 160).default([]),
  pricingNotes: optionalText(1000).default(null),
  targetCustomerNotes: optionalText(1000).default(null),
});
export type CreateOfferingRequest = z.input<typeof CreateOfferingRequestSchema>;

export const UpdateOfferingRequestSchema = z
  .strictObject({
    name: trimmed(120),
    type: OfferingTypeSchema,
    description: optionalText(600),
    keyFeatures: list(8, 160),
    useCases: list(6, 160),
    pricingNotes: optionalText(1000),
    targetCustomerNotes: optionalText(1000),
    archived: z.boolean(),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Change at least one field.');
export type UpdateOfferingRequest = z.infer<typeof UpdateOfferingRequestSchema>;

export const ReorderOfferingsRequestSchema = z.strictObject({
  ids: z.array(z.uuid()).min(1).max(MAX_ACTIVE_OFFERINGS),
});
export type ReorderOfferingsRequest = z.infer<typeof ReorderOfferingsRequestSchema>;

export const AnalysisRunSchema = z.object({
  id: z.uuid(),
  businessProfileId: z.uuid(),
  status: AnalysisStatusSchema,
  step: AnalysisStepSchema,
  source: z.enum(['CRAWL', 'PASTED_TEXT']),
  pagesDiscovered: z.int().nonnegative(),
  pagesFetched: z.int().nonnegative(),
  maxPages: z.int().positive(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  /** What the user can do next after a failure (empty otherwise). */
  options: z.array(AnalysisRecoveryOptionSchema),
  /** Credits this analysis costs (0 for the first analysis of a profile). */
  credits: z.number().nonnegative(),
  startedAt: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type AnalysisRun = z.infer<typeof AnalysisRunSchema>;

export const BusinessProfileDetailSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  websiteUrl: z.string(),
  domain: z.string(),
  status: BusinessProfileStatusSchema,
  summary: z.string().nullable(),
  valueProposition: z.string().nullable(),
  industriesServed: z.array(z.string()),
  targetMarkets: z.array(z.string()),
  differentiators: z.array(z.string()),
  proofPoints: z.array(ProofPointSchema),
  toneOfVoice: ToneOfVoiceSchema.nullable(),
  brandVoice: BrandVoiceSchema,
  editedFields: z.array(EditableProfileFieldSchema),
  /** Every offering, archived ones included (flagged), in display order. */
  offerings: z.array(OfferingSummarySchema),
  lastAnalyzedAt: z.iso.datetime().nullable(),
  /** Archived profiles are read-only and do not count towards the plan limit. */
  archivedAt: z.iso.datetime().nullable(),
  rowVersion: z.int().positive(),
  latestAnalysis: AnalysisRunSchema.nullable(),
  /** What the next "Analyze" costs (PRD §8.4: the first analysis per profile is free). */
  nextAnalysis: z.object({ credits: z.number().nonnegative(), free: z.boolean() }),
});
export type BusinessProfileDetail = z.infer<typeof BusinessProfileDetailSchema>;

export const CreateBusinessProfileResponseSchema = z.object({
  profile: BusinessProfileDetailSchema,
  analysis: AnalysisRunSchema.nullable(),
});
export type CreateBusinessProfileResponse = z.infer<typeof CreateBusinessProfileResponseSchema>;

// ------------------------------------------------------------------ list (BIZ-06)

export const BusinessProfileListQuerySchema = z.strictObject({
  archived: z.enum(['true', 'false']).default('false'),
});

export const BusinessProfileListItemSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  domain: z.string(),
  websiteUrl: z.string(),
  status: BusinessProfileStatusSchema,
  archivedAt: z.iso.datetime().nullable(),
  lastAnalyzedAt: z.iso.datetime().nullable(),
  offeringsCount: z.int().nonnegative(),
  latestAnalysisStatus: AnalysisStatusSchema.nullable(),
  rowVersion: z.int().positive(),
});
export type BusinessProfileListItem = z.infer<typeof BusinessProfileListItemSchema>;

export const BusinessProfileListSchema = z.object({
  data: z.array(BusinessProfileListItemSchema),
  /** Non-archived profiles against the plan limit (PRD §8.3). */
  usage: z.object({ used: z.int().nonnegative(), limit: z.int().nonnegative() }),
});
export type BusinessProfileList = z.infer<typeof BusinessProfileListSchema>;
