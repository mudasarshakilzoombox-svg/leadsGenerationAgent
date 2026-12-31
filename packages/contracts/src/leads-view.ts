// Read-only dashboard contracts (ADR-0035). The API returns these and the web parses them.
import { z } from 'zod';
import { ScoreReasonSchema, TierSchema } from './scoring.js';
import { LEAD_STAGES } from './taxonomy.js';
import { ListQuerySchema, EMAIL_STATUSES } from './paging.js';
import { id, iso, ContactRefSchema, CompanyRefSchema } from './fields.js';

/** Find Leads sorts (SCO-01): newest first, or the highest score first (unscored last). */
export const LEAD_SORTS = ['newest', 'score'] as const;
export const LeadQuerySchema = ListQuerySchema.extend({
  sort: z.enum(LEAD_SORTS).default('newest'),
  tier: TierSchema.optional(),
  stage: z.enum(LEAD_STAGES).optional(),
  icpId: id.optional(),
  /** Leads a discovery run added or matched (DISC-03 "View leads"). */
  discoveryRunId: id.optional(),
  /** Leads a CSV import added or matched ("View leads"). */
  importBatchId: id.optional(),
});
export const LeadItemSchema = z.object({
  id,
  stage: z.enum(LEAD_STAGES),
  tier: TierSchema.nullable(),
  score: z.number().int().nullable(),
  scoredAt: iso.nullable(),
  /** The tier was set by a person (SCO-03). */
  tierOverridden: z.boolean(),
  /** The scoring job has not caught up with a change yet (ADR-0052). */
  scoringPending: z.boolean(),
  /** The first reasons of the latest score, for the grid tooltip (SCO-02). */
  topReasons: z.array(ScoreReasonSchema),
  createdAt: iso,
  contact: ContactRefSchema.extend({
    title: z.string().nullable(),
    emailStatus: z.enum(EMAIL_STATUSES),
  }),
  company: CompanyRefSchema.nullable(),
  icp: z.object({ id, name: z.string() }),
});
export type LeadItem = z.infer<typeof LeadItemSchema>;

export const LeadListItemSchema = z.object({
  id,
  name: z.string(),
  description: z.string().nullable(),
  membersCount: z.number().int(),
  createdAt: iso,
});
export type LeadListItem = z.infer<typeof LeadListItemSchema>;
export const LeadListDetailSchema = LeadListItemSchema.extend({ leads: z.array(LeadItemSchema) });
export type LeadListDetail = z.infer<typeof LeadListDetailSchema>;
