import type { Prisma } from '../../../generated/prisma/client.js';

/**
 * How an erasure (CMP-04, DATABASE_DESIGN §8.3, ADR-0059) treats each table, for a PROSPECT's
 * personal data. `satisfies Record<Prisma.ModelName, …>` makes a new model fail to typecheck
 * until someone decides; `erasure-coverage.test.ts` checks that every `erased`, `cascade` or
 * `redacted` table is listed by a participant.
 *
 * - `erased`: rows about the person are deleted by a participant.
 * - `cascade`: deleted by the database with an erased parent (listed by the participant that
 *   deletes the parent).
 * - `redacted`: rows are kept (counts stay right) with the person's data cleared.
 * - `hash-only`: keeps only the HMAC of the address after an erasure.
 * - `retention`: no prospect link; a retention job clears it (named in the comment).
 * - `none`: holds no prospect personal data (workspace users are customers, not data subjects of
 *   a request logged here; company-level data is not personal).
 */
export type ErasureTreatment =
  'erased' | 'cascade' | 'redacted' | 'hash-only' | 'retention' | 'none';

export const ERASURE_COVERAGE = {
  User: 'none',
  AuthIdentity: 'none',
  Session: 'none',
  MfaFactor: 'none',
  VerificationToken: 'none',
  PasswordReset: 'none',
  Plan: 'none',
  Role: 'none',
  Workspace: 'none',
  WorkspaceMember: 'none',
  Invitation: 'none',
  Subscription: 'none',
  // Plans, amounts and provider ids; the payer's details stay with the payment provider.
  BillingCheckout: 'none',
  BillingArchive: 'none',
  Entitlement: 'none',
  CreditGrant: 'none',
  UsageLedger: 'none',
  PaymentEvent: 'none',
  // A draft run's response holds the email written to the person (cleared by the campaigns
  // participant); every other run is cleared after 30 days (`ai-run-payload-purge`).
  AiRun: 'redacted',
  AgentRun: 'none',
  BusinessProfile: 'none',
  Offering: 'none',
  WebsiteAnalysis: 'none',
  // Company websites (company-level facts only, crawled text purged after 90 days).
  CrawledPage: 'none',
  Icp: 'none',
  TargetSegment: 'none',
  IcpGeneration: 'none',
  // Candidate companies only (domain, name, counts).
  DiscoveryRun: 'none',
  UserMilestone: 'none',
  Company: 'none',
  Contact: 'erased',
  Lead: 'cascade',
  LeadScore: 'cascade',
  LeadActivity: 'cascade',
  LeadList: 'none',
  LeadListMember: 'cascade',
  // Provider, lawful basis and actor; no address (rows outlive the contact on purpose).
  DataSource: 'none',
  FieldProvenance: 'cascade',
  EmailVerification: 'erased',
  // Company-level facts only (research.extract drops personal-life facts).
  ResearchFact: 'none',
  ProviderConnection: 'none',
  // Ids and status only, no payloads; purged after 90 days (`provider-calls-purge`).
  ProviderCall: 'retention',
  // File name, headers and the source description; the file itself is deleted after the import.
  ImportBatch: 'none',
  SendingDomain: 'none',
  InboxConnection: 'none',
  Campaign: 'none',
  CampaignStep: 'none',
  CampaignMailbox: 'none',
  CampaignApproval: 'none',
  CampaignLeadRun: 'none',
  CampaignRecipient: 'erased',
  MessageDraft: 'cascade',
  Conversation: 'redacted',
  Message: 'redacted',
  MessageEvent: 'redacted',
  Suppression: 'hash-only',
  // Detached from the contact; keeps only the hash.
  Unsubscribe: 'hash-only',
  // The address is cleared when the erasure completes.
  DsarRequest: 'hash-only',
  ReplyClassification: 'redacted',
  // Ids, type and status only: a task has no text.
  Task: 'none',
  // Text written to or about the person (ADR-0066).
  ConversationReply: 'redacted',
  ReplySuggestion: 'redacted',
  CalendarConnection: 'none',
  Meeting: 'redacted',
  Notification: 'none',
  // Counts per day, no person.
  CampaignDailyStat: 'none',
  MailboxDailyStat: 'none',
  AnalyticsRollupState: 'none',
  // Inbound provider payloads; purged after 30 days (SECURITY retention, Gate 2 R6).
  WebhookEvent: 'retention',
  // Ids and field names only (append-only).
  AuditLog: 'none',
  // Platform controls: ids, scope and a Super Admin's reason; no personal data.
  KillSwitch: 'none',
  SupportSession: 'none',
  BackgroundJob: 'none',
} as const satisfies Record<Prisma.ModelName, ErasureTreatment>;
