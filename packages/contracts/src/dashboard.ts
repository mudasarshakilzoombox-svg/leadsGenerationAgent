// Read-only dashboard contracts (ADR-0035). The API returns these and the web parses them.
import { z } from 'zod';
import { ProviderCatalogEntrySchema, ProviderConnectionSchema } from './integrations.js';
import { UsageMeterSchema } from './billing.js';
import { METRIC_KEYS, RangeKeySchema } from './metrics.js';
import { LAWFUL_BASES } from './imports.js';
import { CountryPolicyEvaluationSchema } from './compliance.js';
import { CompanyFactsSchema } from './enrichment.js';
import { LeadScoreCardSchema, ScoreReasonSchema, TierSchema } from './scoring.js';
import { MilestoneSchema } from './onboarding.js';
import {
  PendingReplySchema,
  ReplyBlockReasonSchema,
  ReplyCategorySchema,
  ReplyClassificationViewSchema,
  ReplyFailureCodeSchema,
} from './inbox.js';
import {
  COUNTRY_CODES,
  EMPLOYEE_RANGES,
  INDUSTRIES,
  LEAD_STAGES,
  SENIORITIES,
} from './taxonomy.js';

const id = z.uuid();
const iso = z.iso.datetime();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** `{ data, nextCursor }` collections (03-api.md §3). */
export const Page = <T extends z.ZodType>(item: T) =>
  z.object({ data: z.array(item), nextCursor: z.string().nullable() });

/** Common list query (03-api.md §5): limit 1-100, signed cursor, search up to 100 chars. */
export const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(512).optional(),
  q: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => (v ? v : undefined)),
});
export type ListQuery = z.infer<typeof ListQuerySchema>;

export const EMAIL_STATUSES = [
  'UNVERIFIED',
  'NOT_FOUND',
  'VALID',
  'CATCH_ALL',
  'UNKNOWN',
  'INVALID',
  'DISPOSABLE',
  'ROLE',
] as const;
export const CAMPAIGN_STATUSES = [
  'DRAFT',
  'PENDING_APPROVAL',
  'SCHEDULED',
  'ACTIVE',
  'PAUSED',
  'COMPLETED',
  'ARCHIVED',
] as const;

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

// ------------------------------------------------------------------------------ records

const CompanyRefSchema = z.object({ id, name: z.string(), domain: z.string() });
const ContactRefSchema = z.object({
  id,
  fullName: z.string().nullable(),
  email: z.string().nullable(),
});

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

export const ProvenanceSchema = z.object({
  field: z.string(),
  provider: z.string(),
  sourceType: z.string(),
  lawfulBasis: z.string(),
  retrievedAt: iso,
  observedAt: iso,
});

export const COMPANY_STATUSES = ['ACTIVE', 'EXCLUDED', 'DO_NOT_CONTACT'] as const;
export const CONTACT_STATUSES = ['ACTIVE', 'DO_NOT_CONTACT'] as const;
export const RECORD_SOURCES = ['DISCOVERY', 'IMPORT', 'MANUAL', 'ENRICHMENT'] as const;
export type RecordSource = (typeof RECORD_SOURCES)[number];

export const CompanyItemSchema = z.object({
  id,
  name: z.string(),
  domain: z.string(),
  industry: z.string().nullable(),
  employeeRange: z.string().nullable(),
  hqCountry: z.string().nullable(),
  status: z.enum(COMPANY_STATUSES),
  contactsCount: z.number().int(),
  /** Company enrichment or homepage research is in progress (ADR-0050). */
  enrichmentPending: z.boolean(),
  researchPending: z.boolean(),
  createdAt: iso,
  /** Set in the "Recently deleted" view (restorable for 30 days, ADR-0049). */
  deletedAt: iso.nullable(),
});
export type CompanyItem = z.infer<typeof CompanyItemSchema>;

export const ContactItemSchema = z.object({
  id,
  fullName: z.string().nullable(),
  title: z.string().nullable(),
  seniority: z.string(),
  email: z.string().nullable(),
  emailStatus: z.enum(EMAIL_STATUSES),
  emailVerifiedAt: iso.nullable(),
  /** Verification or email search is in progress (ADR-0050). */
  verificationPending: z.boolean(),
  emailSearchPending: z.boolean(),
  country: z.string().nullable(),
  /** What the recipient country policy means for this contact (CMP-02, ADR-0051). */
  countryPolicy: CountryPolicyEvaluationSchema.pick({ policy: true, status: true, reason: true }),
  status: z.enum(CONTACT_STATUSES),
  source: z.enum(RECORD_SOURCES),
  company: z.object({ id, name: z.string() }).nullable(),
  createdAt: iso,
  deletedAt: iso.nullable(),
});
export type ContactItem = z.infer<typeof ContactItemSchema>;

/**
 * A multi-value filter as flat query params (`?country=DE&country=FR` or `?country=DE,FR`;
 * ADR-0049). Values are allowlisted by the item schema.
 */
const multi = <T extends z.ZodType>(item: T) =>
  z.preprocess((v: unknown) => {
    if (v === undefined || v === '') return undefined;
    // Non-string values are passed through so the item schema rejects them.
    const raw: unknown[] = Array.isArray(v)
      ? (v as unknown[])
      : typeof v === 'string'
        ? v.split(',')
        : [v];
    const list = raw.map((x) => (typeof x === 'string' ? x.trim() : x)).filter((x) => x !== '');
    return list.length ? [...new Set(list)] : undefined;
  }, z.array(item).max(50).optional());
const dateBound = z.iso.date().optional();
/** `?deleted=true`: the "Recently deleted" view. */
const deletedFlag = z
  .enum(['true', 'false'])
  .optional()
  .transform((v) => v === 'true');

/** Allowlisted sorts (ADR-0049): newest first by default. */
export const RECORD_SORTS = ['-createdAt', 'createdAt', 'name', '-name'] as const;
export type RecordSort = (typeof RECORD_SORTS)[number];

export const ContactListQuerySchema = ListQuerySchema.extend({
  sort: z.enum(RECORD_SORTS).default('-createdAt'),
  emailStatus: multi(z.enum(EMAIL_STATUSES)),
  status: z.enum(CONTACT_STATUSES).optional(),
  source: multi(z.enum(RECORD_SOURCES)),
  country: multi(z.enum(COUNTRY_CODES)),
  seniority: multi(z.enum(SENIORITIES)),
  /** The contact's company industry and size (PRD DISC-05 AC1). */
  industry: multi(z.enum(INDUSTRIES)),
  employeeRange: multi(z.enum(EMPLOYEE_RANGES)),
  companyId: id.optional(),
  /** Contacts with a lead for this ICP (and, with `tier`, in these tiers). */
  icpId: id.optional(),
  tier: multi(TierSchema),
  createdFrom: dateBound,
  createdTo: dateBound,
  deleted: deletedFlag,
});
export type ContactListQuery = z.infer<typeof ContactListQuerySchema>;

export const CompanyListQuerySchema = ListQuerySchema.extend({
  sort: z.enum(RECORD_SORTS).default('-createdAt'),
  industry: multi(z.enum(INDUSTRIES)),
  employeeRange: multi(z.enum(EMPLOYEE_RANGES)),
  hqCountry: multi(z.enum(COUNTRY_CODES)),
  status: z.enum(COMPANY_STATUSES).optional(),
  createdFrom: dateBound,
  createdTo: dateBound,
  deleted: deletedFlag,
});
export type CompanyListQuery = z.infer<typeof CompanyListQuerySchema>;

export const CompanyDetailSchema = CompanyItemSchema.extend({
  rowVersion: z.number().int(),
  excludedReason: z.string().nullable(),
  websiteUrl: z.string().nullable(),
  description: z.string().nullable(),
  technologies: z.array(z.string()),
  fundingStage: z.string().nullable(),
  employeeCount: z.number().int().nullable(),
  hqRegion: z.string().nullable(),
  hqCity: z.string().nullable(),
  enrichedAt: iso.nullable(),
  contacts: z.array(ContactItemSchema),
  provenance: z.array(ProvenanceSchema),
  /** Homepage facts (ENR-04). */
  research: CompanyFactsSchema,
});
export type CompanyDetail = z.infer<typeof CompanyDetailSchema>;

export const ContactDetailSchema = ContactItemSchema.extend({
  rowVersion: z.number().int(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  doNotContactReason: z.string().nullable(),
  linkedinUrl: z.string().nullable(),
  timezone: z.string().nullable(),
  lawfulBasis: z.enum(LAWFUL_BASES),
  /** With the country's note and whether the country is unknown. */
  countryPolicy: CountryPolicyEvaluationSchema,
  /** The address or its domain is on the suppression list (CMP-01): never emailed. */
  suppressed: z.boolean(),
  /** The finder's confidence 0-100 when the email was found by a provider (ENR-01). */
  emailConfidence: z.number().int().nullable(),
  /** The latest verifier check (ENR-02 AC2). */
  verification: z
    .object({ provider: z.string(), checkedAt: iso, subStatus: z.string().nullable() })
    .nullable(),
  /** One score card per ICP the contact is a lead for (SCO-02, SCO-03). */
  leads: z.array(LeadScoreCardSchema),
  provenance: z.array(ProvenanceSchema),
  activity: z.array(z.object({ id, type: z.string(), occurredAt: iso })),
});
export type ContactDetail = z.infer<typeof ContactDetailSchema>;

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

export const IcpOverviewSchema = z.object({
  profiles: z.array(
    z.object({
      id,
      name: z.string(),
      domain: z.string(),
      status: z.string(),
      summary: z.string().nullable(),
      icps: z.array(
        z.object({
          id,
          name: z.string(),
          status: z.string(),
          version: z.number().int(),
          firmographics: z.record(z.string(), z.unknown()),
          painPoints: z.array(z.string()),
          rationale: z.string().nullable(),
          leadsCount: z.number().int(),
          segments: z.array(
            z.object({
              id,
              name: z.string(),
              titleKeywords: z.array(z.string()),
              seniorities: z.array(z.string()),
            }),
          ),
        }),
      ),
    }),
  ),
});
export type IcpOverview = z.infer<typeof IcpOverviewSchema>;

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

export const CONVERSATION_FILTERS = [
  /** What the inbox opens with (INB-01 AC2): an answer or a check is waiting for a person. */
  'needs_attention',
  'all',
  'needs_reply',
  'needs_review',
  'interested',
  'unread',
  /** Mail that matches no lead (INB-01 AC3). */
  'other',
  'snoozed',
  'done',
] as const;
export type ConversationFilter = (typeof CONVERSATION_FILTERS)[number];
export const ConversationQuerySchema = ListQuerySchema.extend({
  filter: z.enum(CONVERSATION_FILTERS).default('all'),
  category: ReplyCategorySchema.optional(),
  mailbox: id.optional(),
  campaign: id.optional(),
  /** A business profile. */
  project: id.optional(),
  /** `me`, `none` or a member's user id. */
  assignee: z.union([z.enum(['me', 'none']), id]).optional(),
});
export type ConversationQuery = z.infer<typeof ConversationQuerySchema>;
export const ConversationItemSchema = z.object({
  id,
  subject: z.string().nullable(),
  status: z.string(),
  isUnread: z.boolean(),
  lastMessageAt: iso,
  snippet: z.string().nullable(),
  category: z.string().nullable(),
  /** An open task asks a person to check the category (INB-02 AC1). */
  needsReview: z.boolean(),
  /** The open "answer this reply" task, if any (INB-03). */
  respondTaskId: id.nullable(),
  assignee: z.object({ userId: id, name: z.string() }).nullable(),
  /** In the future: hidden from the inbox until then. */
  snoozedUntil: iso.nullable(),
  contact: ContactRefSchema.nullable(),
  mailbox: z.object({ id, emailAddress: z.string() }),
});
export type ConversationItem = z.infer<typeof ConversationItemSchema>;
export const ConversationDetailSchema = ConversationItemSchema.extend({
  messages: z.array(
    z.object({
      id,
      direction: z.enum(['OUTBOUND', 'INBOUND']),
      /** Null once the message was redacted by an erasure (CMP-04). */
      fromEmail: z.string().nullable(),
      toEmails: z.array(z.string()),
      subject: z.string().nullable(),
      /** Plain text only: rendered escaped, never as HTML. */
      bodyText: z.string().nullable(),
      /** Sanitised by the API; shown only inside the sandboxed frame (01 §10). */
      bodyHtml: z.string().nullable(),
      /** Remote images were left out; ask again with `?images=1` to see them. */
      hasHiddenImages: z.boolean(),
      attachments: z.array(
        z.object({ name: z.string(), contentType: z.string(), size: z.number().int() }),
      ),
      /** Who wrote it in the inbox; null for a campaign email. */
      sentBy: z.string().nullable(),
      /** Our message bounced. */
      failure: ReplyFailureCodeSchema.nullable(),
      at: iso,
      /** What an inbound message means and what was done because of it (INB-02, INB-03). */
      classification: ReplyClassificationViewSchema.nullable(),
    }),
  ),
  /** Replies still being sent, or that did not go out. */
  pendingReplies: z.array(PendingReplySchema),
  /** Who a reply goes to, and which message it answers. */
  replyTo: z.object({ messageId: id, email: z.string() }).nullable(),
  /** Why the composer is closed, or null. */
  replyBlock: ReplyBlockReasonSchema.nullable(),
  /** The page should ask for the one automatic suggestion (INB-05 AC1; 1 credit). */
  autoSuggest: z.boolean(),
  /** The lead and the campaign the thread belongs to. */
  context: z
    .object({
      campaign: z.object({ id, name: z.string(), status: z.string() }).nullable(),
      stepOrder: z.number().int().nullable(),
      recipientStatus: z.string().nullable(),
      title: z.string().nullable(),
      company: z.string().nullable(),
      tier: z.string().nullable(),
      score: z.number().nullable(),
      stage: z.string().nullable(),
    })
    .nullable(),
});
export const ConversationDetailQuerySchema = z.object({ images: z.literal('1').optional() });
export type ConversationDetail = z.infer<typeof ConversationDetailSchema>;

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

export const MeetingQuerySchema = z.object({
  when: z.enum(['upcoming', 'past']).default('upcoming'),
});
export const MeetingItemSchema = z.object({
  id,
  status: z.string(),
  source: z.string(),
  provider: z.string(),
  startsAt: iso,
  endsAt: iso,
  timezone: z.string().nullable(),
  meetingUrl: z.string().nullable(),
  contact: ContactRefSchema.nullable(),
  campaign: z.object({ id, name: z.string() }).nullable(),
  hostName: z.string().nullable(),
  hostUserId: id.nullable(),
  conversationId: id.nullable(),
  notes: z.string().nullable(),
  /** For If-Match on edit and cancel (ADR-0067). */
  rowVersion: z.number().int(),
});
export type MeetingItem = z.infer<typeof MeetingItemSchema>;

// ------------------------------------------------------------------------------ account

export const IntegrationsSchema = z.object({
  /** BYOK and other provider connections; never credentials (ADR-0044). */
  providers: z.array(ProviderConnectionSchema),
  /** Providers that can be connected in this environment. */
  catalog: z.array(ProviderCatalogEntrySchema),
  mailboxes: z.array(
    z.object({
      id,
      emailAddress: z.string(),
      provider: z.string(),
      status: z.string(),
      statusReason: z.string().nullable(),
      dailyLimit: z.number().int(),
      lastSyncedAt: iso.nullable(),
    }),
  ),
  calendars: z.array(
    z.object({ id, provider: z.string(), status: z.string(), bookingUrl: z.string().nullable() }),
  ),
  domains: z.array(
    z.object({
      id,
      domain: z.string(),
      spf: z.string(),
      dkim: z.string(),
      dmarc: z.string(),
      mx: z.string(),
      lastCheckedAt: iso.nullable(),
    }),
  ),
});
export type Integrations = z.infer<typeof IntegrationsSchema>;

export const BillingSchema = z.object({
  plan: z.object({
    key: z.string(),
    name: z.string(),
    priceMonthlyCents: z.number().int().nullable(),
    status: z.string(),
    trialEndsAt: iso.nullable(),
  }),
  subscription: z
    .object({ status: z.string(), billingInterval: z.string(), currentPeriodEnd: iso.nullable() })
    .nullable(),
  usage: z.object({
    seats: UsageMeterSchema,
    mailboxes: UsageMeterSchema,
    businessProfiles: UsageMeterSchema,
    contacts: UsageMeterSchema,
    activeCampaigns: UsageMeterSchema,
    /** `period` is the calendar month (YYYY-MM), or `total` when the limit covers all sends (trial). */
    emails: UsageMeterSchema.extend({ period: z.string() }),
    credits: z.object({ remaining: z.number(), monthlyIncluded: z.number() }),
  }),
  catalog: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      priceMonthlyCents: z.number().int().nullable(),
      priceAnnualPerMonthCents: z.number().int().nullable(),
      seats: z.number().int(),
      mailboxes: z.number().int(),
      emailsPerMonth: z.number().int().nullable(),
      monthlyCredits: z.number().int(),
      contactsStored: z.number().int(),
      businessProfiles: z.number().int(),
      activeCampaigns: z.number().int().nullable(),
      /** Cents per month; null when the plan has no add-ons. */
      addOns: z.object({ seat: z.number().int(), mailbox: z.number().int() }).nullable(),
    }),
  ),
  packs: z.array(
    z.object({ key: z.string(), credits: z.number().int(), priceCents: z.number().int() }),
  ),
});
export type Billing = z.infer<typeof BillingSchema>;
