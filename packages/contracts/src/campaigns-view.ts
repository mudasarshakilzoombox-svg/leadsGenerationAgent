// Read-only dashboard contracts (ADR-0035). The API returns these and the web parses them.
import { z } from 'zod';
import { ListQuerySchema, CAMPAIGN_STATUSES } from './paging.js';
import { id, iso, ContactRefSchema } from './fields.js';

// ------------------------------------------------------------------------------ outreach

export const CampaignQuerySchema = ListQuerySchema.extend({
  status: z.enum(CAMPAIGN_STATUSES).optional(),
  project: id.optional(),
});
export const CampaignItemSchema = z.object({
  id,
  name: z.string(),
  status: z.enum(CAMPAIGN_STATUSES),
  autonomyLevel: z.string(),
  businessProfileName: z.string(),
  icpName: z.string(),
  recipients: z.number().int(),
  sent: z.number().int(),
  replies: z.number().int(),
  meetings: z.number().int(),
  /** Why a Paused campaign is paused (a `CAMPAIGN_PAUSE_REASONS` value; SND-07, ADR-0062). */
  pausedReason: z.string().nullable().optional(),
  /** For If-Match on pause and resume (03-api §6). */
  rowVersion: z.number().int().optional(),
  createdByUserId: id.nullable().optional(),
  launchedAt: iso.nullable(),
  createdAt: iso,
});
export type CampaignItem = z.infer<typeof CampaignItemSchema>;
export const CampaignDetailSchema = CampaignItemSchema.extend({
  steps: z.array(
    z.object({
      id,
      stepOrder: z.number().int(),
      intent: z.string(),
      delayDays: z.number().int(),
      threadMode: z.string(),
      sent: z.number().int(),
      replies: z.number().int(),
      /** Live leads waiting for this step (SND-08, ADR-0063). */
      scheduled: z.number().int().optional(),
      /** Hard bounces only (soft bounces are retried once). */
      bounced: z.number().int().optional(),
      unsubscribed: z.number().int().optional(),
    }),
  ),
  /** Sends due in the next 24 hours, soonest first, at most 50 (SND-08). */
  upcoming: z
    .array(
      z.object({
        recipientId: id,
        contactName: z.string().nullable(),
        company: z.string().nullable(),
        stepOrder: z.number().int(),
        sender: z.string().nullable(),
        at: iso,
        /** True when no slot is reserved yet: `at` is when the lead becomes due. */
        estimated: z.boolean(),
      }),
    )
    .optional(),
  recipientStatus: z.record(z.string(), z.number().int()),
  approval: z.object({ status: z.string(), decidedAt: iso.nullable() }).nullable(),
  mailboxes: z.array(z.object({ id, emailAddress: z.string() })),
});
export type CampaignDetail = z.infer<typeof CampaignDetailSchema>;

export const SentQuerySchema = ListQuerySchema.extend({
  project: id.optional(),
  campaign: id.optional(),
});
export const SentItemSchema = z.object({
  id,
  conversationId: id,
  subject: z.string().nullable(),
  toEmails: z.array(z.string()),
  contact: ContactRefSchema.nullable(),
  campaign: z.object({ id, name: z.string() }).nullable(),
  stepOrder: z.number().int().nullable(),
  mailbox: z.object({ id, emailAddress: z.string() }),
  sentAt: iso,
  /**
   * Recorded as sent after a crash although the provider could not confirm delivery: never
   * resent (ADR-0023, ADR-0060).
   */
  deliveryUnconfirmed: z.boolean(),
});
export type SentItem = z.infer<typeof SentItemSchema>;

/** Email sequences of a project's campaigns. Step bodies are not part of this read model. */
export const SequencesSchema = z.object({
  data: z.array(
    z.object({
      campaign: z.object({ id, name: z.string(), status: z.enum(CAMPAIGN_STATUSES) }),
      steps: z.array(
        z.object({
          id,
          stepOrder: z.number().int(),
          type: z.string(),
          delayDays: z.number().int(),
          intent: z.string(),
          subject: z.string().nullable(),
        }),
      ),
    }),
  ),
});
export type Sequences = z.infer<typeof SequencesSchema>;
