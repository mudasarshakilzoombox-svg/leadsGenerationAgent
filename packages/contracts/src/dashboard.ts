// Read-only dashboard contracts (ADR-0035). The API returns these and the web parses them.
import { z } from 'zod';
import { METRIC_KEYS, RangeKeySchema } from './metrics.js';
import { MilestoneSchema } from './onboarding.js';
import { id, day } from './fields.js';
import { CAMPAIGN_STATUSES } from './paging.js';

// ------------------------------------------------------------------------------ overview

export const RangeQuerySchema = z.object({ range: RangeKeySchema });

/**
 * Dashboard filters (ADR-0036). `project` is a business profile id and `campaign` a campaign id;
 * the API re-checks both inside the tenant and answers 404 for anything else.
 */
export const OverviewQuerySchema = RangeQuerySchema.extend({
  project: id.optional(),
  campaign: id.optional(),
});
export type OverviewQuery = z.infer<typeof OverviewQuerySchema>;

export const PERFORMANCE_KEYS = ['sent', 'delivered', 'hotLeads', 'creditsUsed'] as const;
export type PerformanceKey = (typeof PERFORMANCE_KEYS)[number];

/** One dashboard performance card: total, previous period, change and a daily series. */
export const PerformanceMetricSchema = z.object({
  key: z.enum(PERFORMANCE_KEYS),
  label: z.string(),
  format: z.enum(['count', 'credits']),
  higherIsBetter: z.boolean(),
  /** `workspace` when the metric cannot be narrowed to the selected project or campaign. */
  scope: z.enum(['filtered', 'workspace']),
  value: z.number().nullable(),
  previous: z.number().nullable(),
  change: z.number().nullable(),
  series: z.array(z.object({ date: day, value: z.number() })),
});
export type PerformanceMetric = z.infer<typeof PerformanceMetricSchema>;

export const KpiSchema = z.object({
  key: z.enum(METRIC_KEYS),
  label: z.string(),
  format: z.enum(['count', 'percent']),
  higherIsBetter: z.boolean(),
  value: z.number().nullable(),
  previous: z.number().nullable(),
  change: z.number().nullable(),
});
export type Kpi = z.infer<typeof KpiSchema>;

export const SeriesPointSchema = z.object({
  date: day,
  sent: z.number().int(),
  replies: z.number().int(),
});
export type SeriesPoint = z.infer<typeof SeriesPointSchema>;

/** Whole days in the workspace time zone, both included; `to` is today (ADR-0068). */
export const ReportRangeSchema = z.object({
  range: RangeKeySchema,
  from: day,
  to: day,
  timezone: z.string(),
});

export const OverviewSchema = ReportRangeSchema.extend({
  kpis: z.array(KpiSchema),
  newLeadsByTier: z.object({
    A: z.number().int(),
    B: z.number().int(),
    C: z.number().int(),
    D: z.number().int(),
  }),
  series: z.array(SeriesPointSchema),
  attention: z.object({
    /** Replies a person still has to answer (open tasks), not unread threads. */
    repliesWaiting: z.number().int(),
    draftsToReview: z.number().int(),
    pendingApprovals: z.number().int(),
    mailboxIssues: z.number().int(),
  }),
  checklist: z.array(
    z.object({ key: z.string(), label: z.string(), done: z.boolean(), href: z.string() }),
  ),
  /** PRD WS-08 AC2: the Owner dismissed the checklist. */
  checklistDismissed: z.boolean(),
  /** Milestones the caller has not seen yet (shown once, ADR-0043). */
  milestones: z.array(MilestoneSchema),
  /** Applied filters, echoed back (null = all). */
  projectId: id.nullable(),
  campaignId: id.nullable(),
  performance: z.array(PerformanceMetricSchema),
});
export type Overview = z.infer<typeof OverviewSchema>;

// ------------------------------------------------------------------------------ projects

/** A project is a business profile (one website) with its campaigns (ADR-0036). */
export const ProjectSchema = z.object({
  id,
  name: z.string(),
  domain: z.string(),
  status: z.string(),
  campaigns: z.array(z.object({ id, name: z.string(), status: z.enum(CAMPAIGN_STATUSES) })),
});
export type Project = z.infer<typeof ProjectSchema>;
export const ProjectsSchema = z.object({
  data: z.array(ProjectSchema),
  /** Workspace-wide unread inbox threads, for the sidebar badge. */
  unreadReplies: z.number().int(),
});
export type Projects = z.infer<typeof ProjectsSchema>;

export const ProjectFilterSchema = z.object({ project: id.optional() });

/** The figures every report row shows, for a campaign, a step or a mailbox. */
export const CampaignFiguresSchema = z.object({
  sent: z.number().int(),
  hardBounced: z.number().int(),
  /** Distinct people with at least one email sent in the range. */
  contacted: z.number().int(),
  replies: z.number().int(),
  positive: z.number().int(),
  unsubscribed: z.number().int(),
  meetings: z.number().int(),
  replyRate: z.number().nullable(),
  positiveReplyRate: z.number().nullable(),
  hardBounceRate: z.number().nullable(),
  unsubscribeRate: z.number().nullable(),
});
export type CampaignFigures = z.infer<typeof CampaignFiguresSchema>;

export const CampaignStatsSchema = CampaignFiguresSchema.extend({
  id,
  name: z.string(),
  status: z.enum(CAMPAIGN_STATUSES),
});

/** The campaigns listed in Analytics, newest first; the export has all of them. */
export const ANALYTICS_CAMPAIGN_LIMIT = 100;

export const AnalyticsSchema = ReportRangeSchema.extend({
  kpis: z.array(KpiSchema),
  series: z.array(SeriesPointSchema),
  campaigns: z.array(CampaignStatsSchema),
  mailboxes: z.array(
    z.object({
      id,
      emailAddress: z.string(),
      status: z.string(),
      sent: z.number().int(),
      hardBounced: z.number().int(),
      hardBounceRate: z.number().nullable(),
      dailyLimit: z.number().int(),
    }),
  ),
  credits: z.object({
    usedByAction: z.array(z.object({ action: z.string(), credits: z.number() })),
    remaining: z.number(),
  }),
});
export type Analytics = z.infer<typeof AnalyticsSchema>;
