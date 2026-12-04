// Enrichment and email verification (PRD ENR-01 to ENR-04 basic, ADR-0050): request bodies and
// results for verify, find email, company enrichment and homepage facts, and the facts themselves.
import { z } from 'zod';

const id = z.uuid();
const iso = z.iso.datetime();

/** At most 500 records per request, like the bulk actions (ADR-0049). */
export const ENRICHMENT_MAX_IDS = 500;
/** A verified email is re-used without a new charge for this long (PRD ENR-02 AC5, §8.4). */
export const VERIFICATION_FRESH_DAYS = 60;
/** Homepage facts are kept and not charged again for this long (PRD §8.4). */
export const RESEARCH_CACHE_DAYS = 90;
/** At most this many facts per company (AIC-OUT-02). */
export const MAX_FACTS_PER_COMPANY = 3;
export const FACT_STATEMENT_MAX = 280;

const ids = (noun: string) =>
  z
    .array(id)
    .min(1, `Select at least one ${noun}.`)
    .max(ENRICHMENT_MAX_IDS, `Select at most ${ENRICHMENT_MAX_IDS} ${noun}s at a time.`)
    .transform((list) => [...new Set(list)]);

/** POST /verifications and POST /contacts/enrich. */
export const ContactIdsRequestSchema = z.strictObject({ contactIds: ids('contact') });
export type ContactIdsRequest = z.infer<typeof ContactIdsRequestSchema>;

/** POST /companies/enrich and POST /companies/research. */
export const CompanyIdsRequestSchema = z.strictObject({ companyIds: ids('company') });
export type CompanyIdsRequest = z.infer<typeof CompanyIdsRequestSchema>;

export const ENRICHMENT_SKIP_REASONS = {
  NOT_FOUND: 'Not found',
  DELETED: 'Deleted',
  EXCLUDED: 'Excluded or marked do not contact',
  SUPPRESSED: 'On the suppression list',
  PENDING: 'Already in progress',
  NO_EMAIL: 'No email address',
  HAS_EMAIL: 'Already has an email address',
  MISSING_NAME: 'First and last name needed',
  NO_DOMAIN: 'No company domain',
} as const;
export type EnrichmentSkipReason = keyof typeof ENRICHMENT_SKIP_REASONS;

/** 202 answer of every enrichment request: work is queued, results arrive on the records. */
export const EnrichmentRequestResultSchema = z.object({
  /** Records queued for work (verification: at most this many credits). */
  queued: z.number().int(),
  /** Already fresh: verified within 60 days or researched within 90 days, at no charge. */
  alreadyFresh: z.number().int(),
  skipped: z.array(
    z.object({
      id,
      reason: z.enum(
        Object.keys(ENRICHMENT_SKIP_REASONS) as [EnrichmentSkipReason, ...EnrichmentSkipReason[]],
      ),
    }),
  ),
});
export type EnrichmentRequestResult = z.infer<typeof EnrichmentRequestResultSchema>;

// ------------------------------------------------------------------ homepage facts (ENR-04)

export const RESEARCH_FACT_TYPES = [
  'NEWS',
  'HIRING',
  'FUNDING',
  'PRODUCT_LAUNCH',
  'TECH_STACK',
  'CONTENT',
  'PARTNERSHIP',
  'AWARD',
  'OTHER',
] as const;
export const ResearchFactTypeSchema = z.enum(RESEARCH_FACT_TYPES);
export type ResearchFactType = z.infer<typeof ResearchFactTypeSchema>;

export const RESEARCH_OUTCOMES = ['FOUND', 'NONE', 'UNREACHABLE', 'BLOCKED'] as const;
export type ResearchOutcome = (typeof RESEARCH_OUTCOMES)[number];

export const ResearchFactSchema = z.object({
  id,
  type: ResearchFactTypeSchema,
  statement: z.string(),
  sourceUrl: z.string(),
  sourceTitle: z.string().nullable(),
  retrievedAt: iso,
  expiresAt: iso,
  /** Added by a user rather than found on the homepage. */
  manual: z.boolean(),
});
export type ResearchFact = z.infer<typeof ResearchFactSchema>;

/** GET /companies/:id/facts (also embedded in the company detail). */
export const CompanyFactsSchema = z.object({
  facts: z.array(ResearchFactSchema),
  outcome: z.enum(RESEARCH_OUTCOMES).nullable(),
  researchedAt: iso.nullable(),
  /** Research was requested and has not finished yet. */
  pending: z.boolean(),
});
export type CompanyFacts = z.infer<typeof CompanyFactsSchema>;

/** POST /companies/:id/facts (ENR-04 AC3): a fact always has a source. */
export const CreateFactRequestSchema = z.strictObject({
  type: ResearchFactTypeSchema,
  statement: z
    .string()
    .trim()
    .min(1, 'Write the fact.')
    .max(FACT_STATEMENT_MAX, `Keep it to ${FACT_STATEMENT_MAX} characters.`),
  sourceUrl: z
    .string()
    .trim()
    .max(2048)
    .pipe(z.url({ protocol: /^https?$/, message: 'Enter the full source link (https://…).' })),
});
export type CreateFactRequest = z.infer<typeof CreateFactRequestSchema>;
