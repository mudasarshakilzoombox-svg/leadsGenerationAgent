// Lead scoring v1 contracts (PRD SCO-01 to SCO-05, ADR-0052). Imports only zod, so icps.ts and
// dashboard.ts can both use it without an import cycle.
import { z } from 'zod';

export const TIERS = ['A', 'B', 'C', 'D'] as const;
export const TierSchema = z.enum(TIERS);
export type Tier = z.infer<typeof TierSchema>;

/** PRD SCO-01: A ≥ 80, B 60–79, C 40–59, D < 40. */
export const TIER_THRESHOLDS = { A: 80, B: 60, C: 40 } as const;

/** The three weighted parts of a score (SCO-01). Intent and engagement are V1 (SCO-07). */
export const SCORE_COMPONENTS = ['fit', 'persona', 'dataQuality'] as const;
export type ScoreComponent = (typeof SCORE_COMPONENTS)[number];
export const SCORE_COMPONENT_LABELS: Record<ScoreComponent, string> = {
  fit: 'Company fit',
  persona: 'Persona fit',
  dataQuality: 'Data quality',
};

const weight = z.int().min(0).max(100);
/** Per-ICP weights in percent (SCO-01 AC2): they add up to 100. */
export const ScoringWeightsSchema = z
  .strictObject({ fit: weight, persona: weight, dataQuality: weight })
  .refine((w) => w.fit + w.persona + w.dataQuality === 100, {
    message: 'The weights must add up to 100.',
  });
export type ScoringWeights = z.infer<typeof ScoringWeightsSchema>;

/** PRD SCO-01 defaults: firmographic fit 50%, persona fit 30%, data quality 20%. */
export const DEFAULT_SCORING_WEIGHTS: ScoringWeights = Object.freeze({
  fit: 50,
  persona: 30,
  dataQuality: 20,
});

export const REASON_OUTCOMES = ['MATCH', 'PARTIAL', 'MISS', 'UNKNOWN'] as const;
export type ReasonOutcome = (typeof REASON_OUTCOMES)[number];

/** One line of the breakdown (SCO-02), e.g. "Industry matches: SaaS". */
export const ScoreReasonSchema = z.object({
  component: z.enum(SCORE_COMPONENTS),
  code: z.string(),
  outcome: z.enum(REASON_OUTCOMES),
  text: z.string(),
});
export type ScoreReason = z.infer<typeof ScoreReasonSchema>;

const part = z.int().min(0).max(100);
/** `lead_scores.breakdown` (DATABASE_DESIGN: `{fit, persona, dataQuality, …, schemaVersion}`). */
export const ScoreBreakdownSchema = z.object({
  fit: part,
  persona: part,
  dataQuality: part,
  intent: z.null(),
  engagement: z.null(),
  aiAdjustment: z.null(),
  weights: ScoringWeightsSchema,
  reasons: z.array(ScoreReasonSchema),
  /** Hash of everything the score was computed from: an unchanged hash adds no history row. */
  inputHash: z.string(),
  schemaVersion: z.literal(1),
});
export type ScoreBreakdown = z.infer<typeof ScoreBreakdownSchema>;

const reason = z
  .string()
  .trim()
  .min(1, 'Give a reason.')
  .max(500, 'Keep the reason under 500 characters.');

/** PUT /leads/:leadId/tier-override (SCO-03). */
export const TierOverrideRequestSchema = z.strictObject({ tier: TierSchema, reason });
export type TierOverrideRequest = z.infer<typeof TierOverrideRequestSchema>;

/** POST /leads/:leadId/disqualify (SCO-03). */
export const DisqualifyLeadRequestSchema = z.strictObject({ reason });
export type DisqualifyLeadRequest = z.infer<typeof DisqualifyLeadRequestSchema>;

/** POST /leads/rescore (SCO-04): every lead of the ICP's lineage, scored with this version. */
export const RescoreLeadsRequestSchema = z.strictObject({ icpId: z.uuid() });
export type RescoreLeadsRequest = z.infer<typeof RescoreLeadsRequestSchema>;

/** Scoring state of one ICP version: weights and rescore progress (SCO-04 "progress is shown"). */
export const IcpScoringSchema = z.object({
  icpId: z.uuid(),
  version: z.int().positive(),
  status: z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']),
  weights: ScoringWeightsSchema,
  defaultWeights: ScoringWeightsSchema,
  leads: z.object({
    /** Leads on this version. */
    total: z.int().nonnegative(),
    /** Of those, still waiting for the scoring job. */
    pending: z.int().nonnegative(),
    /** Leads of the same ICP still on an older version ("Rescore with new version"). */
    onOlderVersions: z.int().nonnegative(),
  }),
});
export type IcpScoring = z.infer<typeof IcpScoringSchema>;

/** The answer of POST /leads/rescore (202): how many leads were queued. */
export const RescoreLeadsResultSchema = IcpScoringSchema;
export type RescoreLeadsResult = IcpScoring;

/** One leads' score card on the contact detail (SCO-02, SCO-03). */
export const LeadScoreCardSchema = z.object({
  id: z.uuid(),
  icp: z.object({ id: z.uuid(), name: z.string(), version: z.int().positive() }),
  stage: z.string(),
  /** Effective tier: the override when there is one. */
  tier: TierSchema.nullable(),
  computedTier: TierSchema.nullable(),
  score: z.int().nullable(),
  scoredAt: z.iso.datetime().nullable(),
  /** The scoring job has not caught up with a change yet. */
  scoringPending: z.boolean(),
  breakdown: z
    .object({
      fit: part,
      persona: part,
      dataQuality: part,
      weights: ScoringWeightsSchema,
      reasons: z.array(ScoreReasonSchema),
    })
    .nullable(),
  persona: z.string().nullable(),
  override: z
    .object({
      tier: TierSchema,
      reason: z.string().nullable(),
      byName: z.string().nullable(),
      at: z.iso.datetime().nullable(),
    })
    .nullable(),
  disqualified: z
    .object({ reason: z.string().nullable(), at: z.iso.datetime().nullable() })
    .nullable(),
  history: z.array(
    z.object({
      score: z.int(),
      tier: TierSchema,
      icpVersion: z.int(),
      computedAt: z.iso.datetime(),
    }),
  ),
});
export type LeadScoreCard = z.infer<typeof LeadScoreCardSchema>;
