import { z } from 'zod';

/** BullMQ queue names (docs/architecture/06-background-jobs.md §2). */
export const QUEUE_NAMES = {
  system: 'system',
  notifications: 'notifications',
  ai: 'ai',
  /** Reconcilers, purges and other system upkeep. Concurrency 1 (06-background-jobs §2). */
  maintenance: 'maintenance',
  /** Website Analyst: crawl and extract (concurrency 2, one run per workspace at a time). */
  website: 'website',
  /** Prospect discovery (concurrency 2, one run per workspace at a time; ADR-0047). */
  discovery: 'discovery',
  /** Email verification (ADR-0050): platform verifier, one batch per workspace at a time. */
  verification: 'verification',
  /** Email finder, company enrichment and homepage research (ADR-0050). */
  enrichment: 'enrichment',
  /** Deterministic lead scoring (ADR-0052): one job per workspace at a time. */
  scoring: 'scoring',
  /** `campaign.schedule-tick` every 60 s (concurrency 1, single-flight; ADR-0060). */
  campaignScheduler: 'campaign-scheduler',
  /** `email.send`: one outreach email through SendPolicy, exactly once (ADR-0023, ADR-0060). */
  emailSend: 'email-send',
  /** Inbox sync: `inbox.sync-dispatch` every 60 s and `inbox.sync` per mailbox (ADR-0063). */
  inbox: 'inbox',
  /** Analytics rollups (concurrency 1; ADR-0068). */
  analytics: 'analytics',
  /** Verified provider webhooks (payments; ADR-0069). */
  webhooks: 'webhooks',
  /** Trial expiry, credit rollover and the nightly comparison with Stripe (ADR-0069). */
  billing: 'billing',
} as const;
export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/** Job names use `domain.action`. */
export const JOB_NAMES = {
  systemHeartbeat: 'system.heartbeat',
  notifyEmail: 'notify.email',
  /** Every 15 min: members whose local time passed 07:00 (platform entity; NOT-02, ADR-0067). */
  notifyDigestDispatch: 'notify.digest-dispatch',
  /** One member's daily digest (entity: workspace_member, args.localDate; NOT-02). */
  notifyDigest: 'notify.digest',
  /** Runs `system.selftest` through AiActionPipeline: proves routing, provider and metering. */
  aiSelftest: 'ai.selftest',
  /** Runs every registered reconciler once (every 5 min, system context). */
  reconcileSweep: 'reconcile.sweep',
  /** Permanently deletes one workspace whose 30-day restore window ended (PRD WS-07). */
  workspacePurge: 'workspace.purge',
  /** Reads up to 25 pages of the profile's website through SafeFetch (entity: website_analysis). */
  websiteCrawl: 'website.crawl',
  /** Runs `website.extract` on the crawled pages and merges the result (entity: website_analysis). */
  websiteExtract: 'website.extract',
  /** Runs `icp.generate` for one ICP generation (entity: icp_generation). */
  icpGenerate: 'icp.generate',
  /** Runs one discovery run: provider search, admission checks, import (entity: discovery_run). */
  discoveryRun: 'discovery.run',
  /** Imports one attested CSV (entity: import_batch), on the discovery queue (06 §2). */
  importProcess: 'import.process',
  /** Verifies the workspace's pending contacts (entity: workspace; ENR-02, ADR-0050). */
  verifyBatch: 'verify.batch',
  /** Finds emails for the workspace's pending contacts (entity: workspace; ENR-01). */
  enrichContact: 'enrich.contact',
  /** Enriches the workspace's pending companies (entity: workspace; ENR-03). */
  enrichCompany: 'enrich.company',
  /** Homepage facts for the workspace's pending companies (entity: workspace; ENR-04). */
  researchCompany: 'research.company',
  /** Scores the workspace's pending leads (entity: workspace; SCO-01, ADR-0052). */
  scoreLead: 'score.lead',
  /** Checks SPF, DKIM, DMARC and MX of one sending domain (entity: sending_domain; MBX-04). */
  domainDnsCheck: 'domain.dns-check',
  /** Daily mailbox login check and auto-pause upkeep (entity: workspace or platform; MBX-06). */
  mailboxHealthCheck: 'mailbox.health-check',
  /** Refreshes the OAuth tokens of one mailbox before they expire (entity: inbox_connection; MBX-01). */
  mailboxTokenRefresh: 'mailbox.token-refresh',
  /** Writes one message draft: Copywriter run or L0 template render (entity: message_draft; CAM-04). */
  draftGenerate: 'draft.generate',
  /** Activates, schedules and completes campaigns (platform entity; SND-01, ADR-0060). */
  campaignScheduleTick: 'campaign.schedule-tick',
  /** Sends one scheduled step to one recipient (entity: campaign_recipient, args.stepId; SND-01). */
  emailSend: 'email.send',
  /** Picks the mailboxes due for inbox sync and enqueues `inbox.sync` (platform entity; ADR-0063). */
  inboxSyncDispatch: 'inbox.sync-dispatch',
  /** Reads one mailbox's new inbox mail: replies, out-of-office, bounces (entity: inbox_connection; SND-04). */
  inboxSync: 'inbox.sync',
  /** Classifies one inbound message and applies its actions (entity: message; INB-02, ADR-0065). */
  replyClassify: 'reply.classify',
  /** Sends one reply a person wrote in the inbox (entity: conversation_reply; INB-04, ADR-0066). */
  emailReply: 'email.reply',
  /** Writes one suggested reply (entity: reply_suggestion; INB-05, ADR-0066). */
  replySuggest: 'reply.suggest',
  /** Advances one campaign lead run: Quick start or lead refill (entity: campaign_lead_run; ADR-0064). */
  campaignLeadRun: 'campaign.lead-run',
  /** Rolls up email events per day (platform entity, args.pass; ADR-0025, ADR-0068). */
  analyticsRollup: 'analytics.rollup',
  /** Applies one stored webhook event (entity: webhook_event; BIL-01, ADR-0069). */
  webhookProcess: 'webhook.process',
  /** Hourly: ends trials, grace periods and sends the read-only notices (platform entity). */
  billingTrialExpiry: 'billing.trial-expiry',
  /** Hourly: monthly credits of yearly plans and grants a webhook missed (platform entity). */
  billingPeriodRollover: 'billing.period-rollover',
  /** Hourly: tells Owners who are close to a plan limit or out of credits (platform entity). */
  billingUsageAlerts: 'billing.usage-alerts',
  /** Nightly: compares every subscription with Stripe and fixes drift (platform entity). */
  billingReconcile: 'billing.reconcile',
} as const;
export type JobName = (typeof JOB_NAMES)[keyof typeof JOB_NAMES];

/**
 * Every job payload uses this envelope. Payloads carry IDs only:
 * never emails, names, message bodies, tokens or provider responses (AGENTS.md rule 6).
 */
export const JobEnvelopeSchema = z
  .object({
    v: z.literal(1),
    /** null only for platform-level jobs that run in system context. */
    workspaceId: z.uuid().nullable(),
    requestId: z.string().min(1).max(128),
    actorUserId: z.uuid().nullable(),
    entity: z.object({ type: z.string().min(1).max(64), id: z.string().min(1).max(128) }),
    idempotencyKey: z.string().max(200).optional(),
    enqueuedAt: z.iso.datetime(),
    /** Small, non-sensitive parameters only. */
    args: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export type JobEnvelope = z.infer<typeof JobEnvelopeSchema>;
export type JobEnvelopeInput = z.input<typeof JobEnvelopeSchema>;

/**
 * System (transactional) email templates. Recipients are always users or invitations,
 * never contacts (ADR-0008). Tokens are minted by the worker at send time (ADR-0034).
 */
export const EMAIL_TEMPLATES = [
  'auth.verify_email',
  'auth.signup_existing',
  'auth.password_reset',
  'auth.password_changed',
  'auth.new_device',
  'auth.account_locked',
  'auth.mfa_enabled',
  'auth.mfa_reset',
  'auth.mfa_recovery_used',
  'workspace.invitation',
  // Sent for `verification_token` entities: the worker mints the token and sends to `new_email`.
  'auth.email_change_verify',
  'auth.email_changed',
  'auth.identity_link',
  // Sent to a `user` with `args.mailboxId`: a mailbox was paused, disconnected or failed (MBX-06).
  'mailbox.attention',
  // Sent to a `user` with `args.campaignId` (APR-04, CAM-04 AC4; ADR-0058).
  'campaign.launch_requested',
  'campaign.launch_decided',
  'campaign.drafts_out_of_credits',
  // Sent to a `user` with `args.campaignId`: the campaign paused itself (SND-06, ADR-0062).
  'campaign.auto_paused',
  // Sent to a `user` with `args.campaignId` and `args.leadRunId`: Quick start or a lead refill
  // finished or failed (CAM-13, CAM-14, ADR-0064).
  'campaign.lead_run_done',
  'campaign.lead_run_failed',
  // Sent to a `user` with `args.campaignId`: lead refill switched itself off (CAM-14, ADR-0064).
  'campaign.lead_refill_stopped',
  // Sent to a `user` with `args.taskId`: someone is interested or asks something (INB-03, ADR-0065).
  'reply.needs_response',
  // The daily digest of replies still open (NOT-02 AC1, ADR-0067); sent by `notify.digest`.
  'reply.digest',
  // Sent to a `user` (the Owner); the job envelope carries the workspace (SA-02, ADR-0062).
  'workspace.standing_changed',
  // Sent to a `user` (the Owner) with `args.supportSessionId` (SA-05, ADR-0071).
  'support.access_started',
  // Sent to a `user` (the Owner); the job envelope carries the workspace (BIL-05, ADR-0069).
  'billing.trial_ended',
  'billing.plan_ended',
  'billing.payment_failed',
  'billing.sending_paused',
  // Sent to a `user` (the Owner); the numbers come from the notification (BIL-03 AC4, ADR-0070).
  'credits.low',
  'usage.emails_low',
  'usage.emails_reached',
  'usage.contacts_high',
  // Sent to a Super Admin; the job envelope carries the workspace (SA-02 auto-flag, ADR-0062).
  'admin.workspace_flagged',
] as const;
export const EmailTemplateSchema = z.enum(EMAIL_TEMPLATES);
export type EmailTemplate = z.infer<typeof EmailTemplateSchema>;

/** `args` of a `notify.email` job: identifiers only. */
export const NotifyEmailArgsSchema = z.strictObject({
  template: EmailTemplateSchema,
  /** `mailbox.attention` only: the mailbox the email is about. */
  mailboxId: z.uuid().optional(),
  /** `campaign.*` only: the campaign the email is about. */
  campaignId: z.uuid().optional(),
  /** `campaign.lead_run_*` only: the lead run the email is about. */
  leadRunId: z.uuid().optional(),
  /** `reply.needs_response` only: the inbox task the email is about. */
  taskId: z.uuid().optional(),
  /** `support.access_started` only: the support session the email is about. */
  supportSessionId: z.uuid().optional(),
});
