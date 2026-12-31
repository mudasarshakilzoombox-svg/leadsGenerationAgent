// Reports and exports (PRD ANA-02, ANA-03, ANA-04, ANA-08; ADR-0068).
import { z } from 'zod';
import { CAMPAIGN_STATUSES } from './paging.js';
import {
  CampaignFiguresSchema,
  KpiSchema,
  ReportRangeSchema,
  SeriesPointSchema,
} from './dashboard.js';
import { UsageMeterSchema } from './plan-usage.js';
import { INBOX_STATUSES, MAILBOX_STATUS_REASONS } from './mailbox-view.js';
import { RangeKeySchema } from './metrics.js';

const id = z.uuid();
const iso = z.iso.datetime();
const count = z.number().int();

// ------------------------------------------------------------------ ANA-02 campaign report

export const CampaignReportSchema = ReportRangeSchema.extend({
  campaign: z.object({ id, name: z.string(), status: z.enum(CAMPAIGN_STATUSES) }),
  /** The dashboard figures of this campaign, without new leads. */
  kpis: z.array(KpiSchema),
  series: z.array(SeriesPointSchema),
  steps: z.array(
    CampaignFiguresSchema.extend({ id, stepOrder: z.number().int(), intent: z.string() }),
  ),
  /** Every mailbox that sent for this campaign in the range, or is assigned to it now. */
  mailboxes: z.array(CampaignFiguresSchema.extend({ id, emailAddress: z.string() })),
});
export type CampaignReport = z.infer<typeof CampaignReportSchema>;

// ------------------------------------------------------------------ ANA-03 deliverability

/** Sent and hard-bounced emails of one day. */
export const BouncePointSchema = z.object({
  date: z.iso.date(),
  sent: count,
  hardBounced: count,
});
export type BouncePoint = z.infer<typeof BouncePointSchema>;

const BounceFiguresSchema = z.object({
  sent: count,
  hardBounced: count,
  softBounced: count,
  /** Hard bounces the receiving server refused while sending. */
  rejected: count,
  failed: count,
  hardBounceRate: z.number().nullable(),
});

export const DeliverabilitySchema = ReportRangeSchema.extend({
  series: z.array(BouncePointSchema),
  mailboxes: z.array(
    BounceFiguresSchema.extend({
      id,
      emailAddress: z.string(),
      status: z.enum(INBOX_STATUSES),
      statusReason: z.enum(MAILBOX_STATUS_REASONS).nullable(),
      dailyLimit: count,
      series: z.array(BouncePointSchema),
    }),
  ),
  domains: z.array(
    BounceFiguresSchema.extend({
      id,
      domain: z.string(),
      mailboxes: count,
      spf: z.string(),
      dkim: z.string(),
      dmarc: z.string(),
      mx: z.string(),
      lastCheckedAt: iso.nullable(),
    }),
  ),
  /** When mailboxes stopped sending in the range, newest first (at most 100). */
  pauses: z.array(
    z.object({
      id,
      at: iso,
      mailboxId: id,
      emailAddress: z.string(),
      status: z.enum(INBOX_STATUSES),
      reason: z.enum(MAILBOX_STATUS_REASONS).nullable(),
      automatic: z.boolean(),
    }),
  ),
});
export type Deliverability = z.infer<typeof DeliverabilitySchema>;

// ------------------------------------------------------------------ ANA-04 usage

export const UsageSchema = ReportRangeSchema.extend({
  credits: z.object({
    used: z.number(),
    remaining: z.number(),
    byAction: z.array(z.object({ action: z.string(), credits: z.number() })),
    series: z.array(z.object({ date: z.iso.date(), value: z.number() })),
  }),
  /** Use against the plan now; emails count the calendar month (UTC) or the whole trial. */
  limits: z.object({
    emails: z.object({ used: count, limit: count.nullable(), period: z.string() }),
    mailboxes: UsageMeterSchema,
    seats: UsageMeterSchema,
  }),
});
export type Usage = z.infer<typeof UsageSchema>;

// ------------------------------------------------------------------ ANA-08 exports

/** Leads and meetings export everything the workspace has. */
export const FullExportRequestSchema = z.strictObject({});
export const CampaignResultsExportRequestSchema = z.strictObject({ range: RangeKeySchema });
export type CampaignResultsExportRequest = z.infer<typeof CampaignResultsExportRequestSchema>;

export const LEAD_EXPORT_COLUMNS = [
  'Contact',
  'Email',
  'Email status',
  'Title',
  'Company',
  'Company domain',
  'Country',
  'ICP',
  'Stage',
  'Tier',
  'Score',
  'Added',
] as const;

export const CAMPAIGN_RESULTS_EXPORT_COLUMNS = [
  'Campaign',
  'Status',
  'Step',
  'From',
  'To',
  'Sent',
  'Hard bounces',
  'Bounce rate',
  'People contacted',
  'Replies',
  'Reply rate',
  'Positive replies',
  'Positive reply rate',
  'Unsubscribes',
  'Meetings',
] as const;

export const MEETING_EXPORT_COLUMNS = [
  'Starts',
  'Ends',
  'Time zone',
  'Status',
  'Contact',
  'Email',
  'Company',
  'Campaign',
  'Host',
  'Logged',
] as const;
