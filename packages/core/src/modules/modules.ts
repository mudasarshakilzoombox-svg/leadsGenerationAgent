// Nest wiring for the identity, workspace and notification modules (shared by api and worker).
import path from 'node:path';
import { type DynamicModule, Module } from '@nestjs/common';
import { PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../config/config.module.js';
import type { ApiEnv, BaseServerEnv, WorkerEnv } from '../config/env.js';
import { RateLimiter } from '../platform/rate-limit/rate-limiter.js';
import { KillSwitches } from '../platform/kill-switches/kill-switches.js';
import { valkeyKey } from '../queue/jobs.js';
import { REDIS } from '../redis/redis.module.js';
import type { Redis } from 'ioredis';
import { FieldCrypto } from '../security/field-crypto.js';
import { SafeFetch } from '../security/safe-fetch.js';
import { UnsubscribeTokens } from '../security/signed-token.js';
import { AccountQueries } from './account/account.queries.js';
import { PlanUsageCounter } from './account/plan-usage.js';
import { AuditQueries } from './audit/audit.queries.js';
import { AuditService } from './audit/audit.service.js';
import { AuthService } from './identity/application/auth.service.js';
import { SessionService } from './identity/application/session.service.js';
import { MfaService } from './identity/application/mfa.service.js';
import {
  BREACHED_PASSWORD_CHECKER,
  FakeBreachedPasswordChecker,
  HibpBreachedPasswordChecker,
} from './identity/infrastructure/breached-passwords.js';
import {
  FakeHumanVerifier,
  HUMAN_VERIFIER,
  TurnstileHumanVerifier,
} from './identity/infrastructure/human-verifier.js';
import { PasswordHasher } from './identity/infrastructure/password-hasher.js';
import {
  FakeOidcProvider,
  OIDC_PROVIDERS,
  type OidcProviderMap,
  OpenIdClientProvider,
} from './identity/infrastructure/oidc-provider.js';
import { OAuthService } from './identity/application/oauth.service.js';
import { ProfileService } from './identity/application/profile.service.js';
import { AnalyticsInvalidation, AnalyticsRollup, EventStats } from './analytics/index.js';
import { AnalyticsCache, InsightsQueries, ReportExports, ReportQueries } from './insights/index.js';
import { OnboardingQueries, OnboardingService } from './onboarding/index.js';
import {
  DigestService,
  JobFinishedListener,
  MemberNotifications,
  NotificationCenter,
  NotificationEmailPendingReconciler,
  NotificationsPurgeReconciler,
  Notifier,
} from './notifications/index.js';
import { NotificationDeliveryService } from './notifications/notification-delivery.service.js';
import { NotificationDispatcher } from './notifications/notification-dispatcher.js';
import {
  CaptureSystemMailer,
  SmtpSystemMailer,
  SYSTEM_MAILER,
} from './notifications/system-mailer.js';
import { OutreachQueries } from './outreach/outreach.queries.js';
import { ProspectsQueries } from './prospects/prospects.queries.js';
import { InvitationsService } from './workspaces/application/invitations.service.js';
import { MembersService } from './workspaces/application/members.service.js';
import { SeatPolicy } from './workspaces/application/seat-policy.js';
import { WorkspaceService } from './workspaces/application/workspace.service.js';
import { AiRunPayloadReconciler } from '../platform/ai/ai-run-payload.reconciler.js';
import { RECONCILERS, type Reconciler, ReconcilerRunner } from '../platform/jobs/reconciler.js';
import {
  MEMBER_REMOVAL_HOOK,
  type MemberRemovalHook,
  WORKSPACE_LIFECYCLE_HOOKS,
} from './workspaces/application/workspace-lifecycle-hooks.js';
import { WorkspaceLifecycleService } from './workspaces/application/workspace-lifecycle.service.js';
import { WorkspacePurgeDueReconciler } from './workspaces/application/workspace-purge-due.reconciler.js';
import { WorkspacePurgeService } from './workspaces/application/workspace-purge.service.js';
import { WorkspaceSettingsService } from './workspaces/application/workspace-settings.service.js';
import { WorkspaceStandingWriter } from './workspaces/application/workspace-standing.js';
import { WorkspaceBillingWriter } from './workspaces/application/workspace-billing.js';
import { AgentRunRecorder } from '../platform/ai/agent-runs.js';
import { Fairness } from '../platform/jobs/fairness.js';
import {
  CreditReservationsStaleReconciler,
  CreditTrialGrantMissingReconciler,
} from './billing/application/credit-reconcilers.js';
import { CreditQueries } from './billing/application/credit.queries.js';
import { CreditsService } from './billing/application/credits.service.js';
import { BusinessProfileQueries } from './business-profile/application/business-profile.queries.js';
import { BusinessProfilesService } from './business-profile/application/business-profiles.service.js';
import { OfferingsService } from './business-profile/application/offerings.service.js';
import {
  CrawledPageContentPurgeReconciler,
  WebsiteAnalysisStuckReconciler,
} from './business-profile/application/analysis-reconcilers.js';
import { AnalysisRunner, PAGE_FETCHER } from './business-profile/application/analysis-runner.js';
import { AnalysisJobs } from './business-profile/infrastructure/analysis-jobs.js';
import type { PageFetcher } from './business-profile/infrastructure/crawler.js';
import { FixtureSiteFetcher } from './business-profile/infrastructure/fixture-sites.js';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { IcpGenerationStuckReconciler } from './icp/application/icp-generation.reconciler.js';
import { IcpGenerationRunner } from './icp/application/icp-generation.runner.js';
import {
  CampaignAutoPauseResumeReconciler,
  CampaignQueries,
  CampaignScheduler,
  CampaignSendSource,
  CampaignsErasure,
  CampaignsInbound,
  CampaignsOptOut,
  CampaignSuspension,
  CampaignsService,
  CampaignStepsService,
  DraftGenerationDueReconciler,
  DraftGenerationResumeReconciler,
  DraftGenerationRunner,
  DraftGenerationService,
  DraftGenerationStuckReconciler,
  DraftJobs,
  DraftsService,
  CampaignLeadRefillReconciler,
  CampaignLeadRunsReconciler,
  LeadRefillService,
  LeadRefillStopper,
  LeadRunAdvancer,
  LeadRunJobs,
  LeadRunListener,
  LeadRunQueries,
  QuickStartService,
  EmailSendOrphansReconciler,
  EnrollmentsService,
  LaunchService,
  SendJobs,
} from './campaigns/index.js';
import {
  BillingArchivesPurgeReconciler,
  BillingJobs,
  BillingLifecycle,
  BillingNotices,
  BillingQueries,
  BillingService,
  BillingUpkeep,
  BillingWebhooks,
  EmailAllowance,
  EntitlementService,
  UsageAlerts,
  FakeStripeDelivery,
  Payments,
  PAYMENTS_CONFIG,
  paymentsConfigFromEnv,
  PLAN_USAGE,
  PlanCredits,
  SubscriptionSync,
  WebhookEventsPendingReconciler,
  WORKSPACE_BILLING_STORE,
} from './billing/index.js';
import {
  ConversationsService,
  InboxReplySource,
  RepliesService,
  ReplyJobs,
  ReplySendPendingReconciler,
  ReplyStateReader,
  ReplySuggester,
  ReplySuggestionStuckReconciler,
  SuggestionsService,
  ReplyActions,
  ReplyClassificationMissingReconciler,
  ReplyClassifier,
  ReplyNotifier,
  ReplyReviewService,
  ReplyTaskNotifyReconciler,
} from './inbox/index.js';
import { LeadStageWriter } from './scoring/application/lead-stage.writer.js';
import {
  KillSwitchAdmin,
  StandingAdmin,
  SupportAccess,
  SupportSessionsExpiredReconciler,
  SystemHealthService,
  WorkspaceDirectory,
  WorkspaceStandingFlagReconciler,
} from './admin/index.js';
import {
  EmailSendStuckReconciler,
  MimeBuilder,
  OUTBOUND_SOURCE,
  REPLY_SOURCE,
  INBOUND_EFFECTS,
  InboundProcessor,
  InboxJobs,
  InboxSync,
  InboxSyncLagReconciler,
  BounceProcessor,
  EmailEventsOptOut,
  OutboundSender,
  ReplyEvents,
} from './email-engine/index.js';
import { MeetingQueries, MeetingsService } from './meetings/index.js';
import { MailboxSender } from './mailboxes/sending.js';
import { IcpGenerationService } from './icp/application/icp-generation.service.js';
import { IcpQueries } from './icp/application/icp.queries.js';
import { IcpsService } from './icp/application/icps.service.js';
import { IcpJobs } from './icp/infrastructure/icp-jobs.js';
import {
  ConnectionsService,
  createProviderTransports,
  CredentialVault,
  MailboxCredentials,
  DataProviderAccess,
  PLATFORM_CREDENTIALS,
  platformCredentialsFromEnv,
  PROVENANCE_SINK,
  PROVIDER_TRANSPORTS,
  ProviderCallRecorder,
  ProviderCaller,
  ProviderCallsPurgeReconciler,
  ProviderCredentialReencryptReconciler,
  SharedCircuitBreaker,
  WebhookEventsPurgeReconciler,
  WebhookInbox,
} from './integrations/index.js';
import {
  ComplianceErasure,
  CountryPolicyService,
  DsarAddressPurgeReconciler,
  DsarExportQueries,
  DsarService,
  ERASURE_PARTICIPANTS,
  ErasureJournal,
  OPT_OUT_PARTICIPANTS,
  type OptOutParticipant,
  UnsubscribeService,
  ErasureJournalPendingReconciler,
  type ErasureParticipant,
  ErasureReapplyService,
  ErasureService,
  OutreachHistoryErasure,
  SuppressionChecker,
  SuppressionService,
  SuppressionWriter,
} from './compliance/index.js';
import {
  DataSourceRecorder,
  DiscoveryJobs,
  DiscoveryQueries,
  DiscoveryRunner,
  DiscoveryRunStuckReconciler,
  DiscoveryService,
  ImportFilesPurgeReconciler,
  ImportJobs,
  ImportQueries,
  ImportRunner,
  ImportService,
  ImportStuckReconciler,
  CsvExporter,
  ContactExportService,
  LeadListsService,
  ProspectingErasure,
  RecordsDeletedPurgeReconciler,
  RecordsService,
} from './prospecting/index.js';
import {
  EmailVerificationsRetentionReconciler,
  VerificationAutoReconciler,
  VerificationErasure,
  VerificationJobs,
  VerificationRequestsStaleReconciler,
  VerificationRunner,
  EmailStatusWriter,
  VerificationService,
} from './verification/index.js';
import {
  LeadScoreCards,
  LeadScoringService,
  ScoringJobs,
  ScoringPendingReconciler,
  ScoringRunner,
  ScoringTriggers,
} from './scoring/index.js';
import {
  AutoResearch,
  EnrichmentJobs,
  EnrichmentRequestsStaleReconciler,
  EnrichmentRunner,
  EnrichmentService,
  ResearchFactsExpiredReconciler,
} from './enrichment/index.js';
import {
  DomainDnsChecker,
  FakeMailboxProvider,
  FakeMailDnsResolver,
  FileInboxStore,
  FileSentStore,
  MAIL_DNS_RESOLVER,
  MAILBOX_PROVIDER,
  MAILBOX_OAUTH_SETTINGS,
  MailboxesService,
  MailboxHealthDueReconciler,
  MailboxHealthService,
  MailboxJobs,
  mailboxOAuthSettingsFromEnv,
  MailboxOAuthService,
  MailboxOwnership,
  MailboxReader,
  MailboxStatusWriter,
  MailboxThrottleResumeReconciler,
  MailboxTokenRefreshDueReconciler,
  MailboxTokens,
  OAuthMailboxClient,
  NodeMailDnsResolver,
  publicMailHostPolicy,
  SendingDomainDnsDueReconciler,
  SendingDomainsService,
  SmtpImapProvider,
} from './mailboxes/index.js';
import {
  DEFAULT_FILE_STORAGE_DIR,
  FILE_STORAGE,
  type FileStorage,
  LocalFileStorage,
} from '../platform/files/index.js';

/**
 * Audit, rate limits, the email dispatcher/deliverer and the security utilities (FieldCrypto,
 * UnsubscribeTokens, SafeFetch). Requires QueueModule.
 */
@Module({})
export class PlatformServicesModule {
  static forRoot(): DynamicModule {
    const providers = [
      AuditService,
      RateLimiter,
      // Super Admin kill switches, read by sending, AI and providers (PRD SA-03, ADR-0062).
      KillSwitches,
      NotificationDispatcher,
      // The bell and its emails (NOT-01, NOT-02, ADR-0067).
      Notifier,
      MemberNotifications,
      NotificationDeliveryService,
      {
        provide: SYSTEM_MAILER,
        inject: [APP_CONFIG],
        useFactory: (env: BaseServerEnv & Partial<Pick<WorkerEnv, 'SMTP_URL' | 'MAIL_FROM'>>) =>
          env.SMTP_URL
            ? new SmtpSystemMailer(
                env.SMTP_URL,
                env.MAIL_FROM ?? 'Lead Generation Agent <no-reply@localhost>',
              )
            : new CaptureSystemMailer(),
      },
      {
        provide: FieldCrypto,
        inject: [APP_CONFIG],
        useFactory: (env: BaseServerEnv) => FieldCrypto.fromEnv(env),
      },
      {
        provide: UnsubscribeTokens,
        inject: [APP_CONFIG],
        useFactory: (env: BaseServerEnv) => UnsubscribeTokens.fromEnv(env),
      },
      {
        // Private files (CSV imports, error reports; ADR-0048): the volume shared by api and worker.
        provide: FILE_STORAGE,
        inject: [APP_CONFIG],
        useFactory: (env: BaseServerEnv) =>
          new LocalFileStorage(env.FILE_STORAGE_DIR ?? DEFAULT_FILE_STORAGE_DIR),
      },
      {
        provide: SafeFetch,
        inject: [APP_CONFIG, PinoLogger],
        useFactory: (env: BaseServerEnv, logger: PinoLogger) => {
          logger.setContext(SafeFetch.name);
          return new SafeFetch({
            userAgent: `LeadGenAgentBot/1.0 (+${new URL('/bot', env.APP_ORIGIN).href})`,
            logger,
          });
        },
      },
    ];
    return { module: PlatformServicesModule, global: true, providers, exports: providers };
  }
}

/** Identity (signup, login, sessions) and workspaces (create, members, invitations). API only. */
@Module({})
export class IdentityModule {
  static forRoot(): DynamicModule {
    const providers = [
      PasswordHasher,
      SessionService,
      MfaService,
      AuthService,
      WorkspaceService,
      WorkspaceSettingsService,
      WorkspaceLifecycleService,
      MembersService,
      InvitationsService,
      SeatPolicy,
      // Read models for the dashboard (ADR-0035).
      AnalyticsCache,
      // Super Admin console and the customer's audit page, API side (SA-01 to SA-06, CMP-06).
      AuditQueries,
      WorkspaceDirectory,
      SystemHealthService,
      InsightsQueries,
      ReportQueries,
      ReportExports,
      OnboardingQueries,
      OnboardingService,
      ProspectsQueries,
      OutreachQueries,
      AccountQueries,
      CreditQueries,
      NotificationCenter,
      // Prospect discovery, API side (DISC-02/03, ADR-0047): DiscoveryQueries and
      // DiscoveryService moved to ProspectingModule (lead refill starts runs in the worker).
      // CSV import, API side (DISC-04, ADR-0048).
      ImportQueries,
      ImportService,
      // Records management (DISC-05/06, ADR-0049).
      RecordsService,
      LeadListsService,
      CsvExporter,
      ContactExportService,
      // Campaign model: setup, sequence and enrollment (CAM-01/02/03/06/07, ADR-0057).
      // CampaignsService, EnrollmentsService and DraftGenerationService are in CampaignsModule.
      CampaignStepsService,
      CampaignQueries,
      // Copywriter drafts, review queue and launch approval, API side (CAM-04/05, APR-01 to
      // APR-04, ADR-0058).
      DraftsService,
      LaunchService,
      // Quick start and lead refill settings, API side (CAM-13, CAM-14, ADR-0064).
      LeadRunQueries,
      QuickStartService,
      LeadRefillService,
      // Enrichment requests and homepage facts, API side (ENR-01/03/04, ADR-0050).
      EnrichmentService,
      // Suppression list and country policy, API side (CMP-01/02, ADR-0051).
      SuppressionService,
      CountryPolicyService,
      // Data subject requests, API side (CMP-04, ADR-0059).
      DsarService,
      // Lead scoring, API side (SCO-02 to SCO-04, ADR-0052).
      LeadScoreCards,
      LeadScoringService,
      // Mailboxes and sending domains, API side (MBX-02, MBX-04 to MBX-06, ADR-0053).
      MailboxesService,
      SendingDomainsService,
      // Microsoft 365 and Gmail mailboxes through OAuth, API side (MBX-01, MBX-03, ADR-0054).
      MailboxOAuthService,
      {
        provide: BREACHED_PASSWORD_CHECKER,
        inject: [APP_CONFIG],
        useFactory: (env: ApiEnv) =>
          env.INTEGRATIONS_MODE === 'real'
            ? new HibpBreachedPasswordChecker()
            : new FakeBreachedPasswordChecker(),
      },
      {
        provide: HUMAN_VERIFIER,
        inject: [APP_CONFIG],
        useFactory: (env: ApiEnv) =>
          env.INTEGRATIONS_MODE === 'real' && env.TURNSTILE_SECRET_KEY
            ? new TurnstileHumanVerifier(env.TURNSTILE_SECRET_KEY)
            : new FakeHumanVerifier(),
      },
      OAuthService,
      ProfileService,
      {
        provide: OIDC_PROVIDERS,
        inject: [APP_CONFIG, REDIS],
        useFactory: (env: ApiEnv, redis: Redis): OidcProviderMap => {
          if (env.INTEGRATIONS_MODE === 'fake') {
            const prefix = valkeyKey(env, 'oauth-fake');
            return {
              google: new FakeOidcProvider('google', env.APP_ORIGIN, redis, prefix),
              microsoft: new FakeOidcProvider('microsoft', env.APP_ORIGIN, redis, prefix),
            };
          }
          const map: OidcProviderMap = {};
          if (env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET) {
            map.google = new OpenIdClientProvider(
              'google',
              env.GOOGLE_OAUTH_CLIENT_ID,
              env.GOOGLE_OAUTH_CLIENT_SECRET,
            );
          }
          if (env.MS_OAUTH_CLIENT_ID && env.MS_OAUTH_CLIENT_SECRET) {
            map.microsoft = new OpenIdClientProvider(
              'microsoft',
              env.MS_OAUTH_CLIENT_ID,
              env.MS_OAUTH_CLIENT_SECRET,
            );
          }
          return map;
        },
      },
    ];
    return { module: IdentityModule, global: true, providers, exports: providers };
  }
}

/**
 * Worker-only upkeep (06-background-jobs §9, ADR-0038): the reconciler framework, its
 * reconcilers and the workspace purge. Requires RedisModule, QueueModule and
 * PlatformServicesModule.
 */
/**
 * Super Admin tools, shared by api and worker (PRD SA-02, SA-03; ADR-0062): kill switch writes and
 * account standing changes with their effects. Requires PlatformServicesModule.
 */
@Module({})
export class AdminModule {
  static forRoot(): DynamicModule {
    const providers = [
      WorkspaceStandingWriter,
      CampaignSuspension,
      StandingAdmin,
      KillSwitchAdmin,
      SupportAccess,
    ];
    return { module: AdminModule, global: true, providers, exports: providers };
  }
}

@Module({})
export class MaintenanceModule {
  static forRoot(): DynamicModule {
    const reconcilers = [
      WorkspacePurgeDueReconciler,
      AiRunPayloadReconciler,
      WebsiteAnalysisStuckReconciler,
      CrawledPageContentPurgeReconciler,
      IcpGenerationStuckReconciler,
      ProviderCredentialReencryptReconciler,
      ProviderCallsPurgeReconciler,
      CreditReservationsStaleReconciler,
      CreditTrialGrantMissingReconciler,
      // Payments (BIL-01, ADR-0069).
      WebhookEventsPendingReconciler,
      WebhookEventsPurgeReconciler,
      BillingArchivesPurgeReconciler,
      // Notifications (NOT-01, NOT-02, ADR-0067).
      NotificationEmailPendingReconciler,
      NotificationsPurgeReconciler,
      DiscoveryRunStuckReconciler,
      ImportStuckReconciler,
      ImportFilesPurgeReconciler,
      RecordsDeletedPurgeReconciler,
      VerificationAutoReconciler,
      VerificationRequestsStaleReconciler,
      EmailVerificationsRetentionReconciler,
      EnrichmentRequestsStaleReconciler,
      ResearchFactsExpiredReconciler,
      ScoringPendingReconciler,
      MailboxHealthDueReconciler,
      SendingDomainDnsDueReconciler,
      MailboxThrottleResumeReconciler,
      MailboxTokenRefreshDueReconciler,
      DraftGenerationStuckReconciler,
      DraftGenerationDueReconciler,
      DraftGenerationResumeReconciler,
      // Data subject requests (CMP-04, ADR-0059).
      ErasureJournalPendingReconciler,
      DsarAddressPurgeReconciler,
      // Send engine (SND-01 to SND-03, ADR-0023, ADR-0060).
      EmailSendStuckReconciler,
      EmailSendOrphansReconciler,
      CampaignAutoPauseResumeReconciler,
      // Account standing auto-flag (SA-02, ADR-0062).
      WorkspaceStandingFlagReconciler,
      SupportSessionsExpiredReconciler,
      // Inbox sync (SND-04, ADR-0063).
      InboxSyncLagReconciler,
      // Reply classification (INB-02, INB-03, ADR-0065).
      ReplyClassificationMissingReconciler,
      ReplyTaskNotifyReconciler,
      // Replies and suggested replies (INB-04, INB-05, ADR-0066).
      ReplySendPendingReconciler,
      ReplySuggestionStuckReconciler,
      // Quick start and lead refill (CAM-13, CAM-14, ADR-0064).
      CampaignLeadRunsReconciler,
      CampaignLeadRefillReconciler,
    ];
    const providers = [
      WorkspacePurgeService,
      MailboxHealthService,
      ...reconcilers,
      {
        provide: RECONCILERS,
        inject: reconcilers,
        useFactory: (...list: Reconciler[]): Reconciler[] => list,
      },
      ReconcilerRunner,
    ];
    return { module: MaintenanceModule, global: true, providers, exports: providers };
  }
}

/**
 * Business profiles and the credit ledger (BIZ-01 to BIZ-03, ADR-0041, ADR-0046): the API's create, analyze,
 * review and confirm, and the job producer. Shared by api and worker. Requires QueueModule and
 * PlatformServicesModule.
 */
@Module({})
export class BusinessProfileModule {
  static forRoot(): DynamicModule {
    const providers = [
      CreditsService,
      EntitlementService,
      EmailAllowance,
      AgentRunRecorder,
      AnalysisJobs,
      BusinessProfileQueries,
      BusinessProfilesService,
      OfferingsService,
    ];
    return { module: BusinessProfileModule, global: true, providers, exports: providers };
  }
}

/**
 * Worker side of the Website Analyst: the crawler's page fetcher (SafeFetch; the built-in
 * fixture sites in front of it in fake mode), the runner and the fairness lease. Requires
 * AiModule and BusinessProfileModule.
 */
@Module({})
export class WebsiteAnalystModule {
  static forRoot(): DynamicModule {
    const providers = [
      {
        provide: PAGE_FETCHER,
        inject: [APP_CONFIG, SafeFetch],
        useFactory: (env: BaseServerEnv, safeFetch: SafeFetch): PageFetcher =>
          env.INTEGRATIONS_MODE === 'fake' ? new FixtureSiteFetcher(safeFetch) : safeFetch,
      },
      AnalysisRunner,
      Fairness,
    ];
    return { module: WebsiteAnalystModule, global: true, providers, exports: providers };
  }
}

/**
 * In-process domain events (AGENTS.md rule 4). Import once per app (api and worker).
 */
@Module({})
export class DomainEventsModule {
  static forRoot(): DynamicModule {
    return { module: DomainEventsModule, imports: [EventEmitterModule.forRoot()], global: true };
  }
}

/**
 * ICP Strategist (ICP-01 to ICP-03, ADR-0042): queries, versioning, generation requests (and the
 * "profile confirmed" listener). Shared by api and worker; requires BusinessProfileModule.
 */
@Module({})
export class IcpModule {
  static forRoot(): DynamicModule {
    const providers = [IcpJobs, IcpQueries, IcpsService, IcpGenerationService];
    return { module: IcpModule, global: true, providers, exports: providers };
  }
}

/**
 * Campaigns, shared by api and worker: the `draft.generate` enqueuer (CAM-04, ADR-0058), and
 * what campaign lead runs need on both sides (CAM-13, CAM-14, ADR-0064): campaign creation,
 * enrollment, draft generation, the `campaign.lead-run` enqueuer, its advancer and listener.
 * Requires ProspectingModule, IntegrationsModule and BusinessProfileModule.
 */
@Module({})
export class CampaignsModule {
  static forRoot(): DynamicModule {
    const providers = [
      DraftJobs,
      CampaignsService,
      EnrollmentsService,
      DraftGenerationService,
      LeadRunJobs,
      LeadRefillStopper,
      LeadRunAdvancer,
      LeadRunListener,
    ];
    return { module: CampaignsModule, global: true, providers, exports: providers };
  }
}

/** Worker side of the Copywriter. Requires AiModule and CampaignsModule. */
@Module({})
export class CampaignsWorkerModule {
  static forRoot(): DynamicModule {
    const providers = [DraftGenerationRunner];
    return { module: CampaignsWorkerModule, global: true, providers, exports: providers };
  }
}

/**
 * Worker-only send engine (SND-01 to SND-03, ADR-0023, ADR-0060): the scheduler tick, the
 * OutboundSender (SendPolicy, MIME, exactly-once) with the campaign send source, the mailbox
 * sender (only the OutboundSender may use it, AGENTS.md rule 11) and the email allowance.
 * Requires MailboxesModule, ProspectingModule (suppression), EnrichmentModule (re-verify) and
 * PlatformServicesModule.
 */
@Module({})
export class SendingModule {
  static forRoot(): DynamicModule {
    const providers = [
      MailboxSender,
      MimeBuilder,
      CampaignSendSource,
      { provide: OUTBOUND_SOURCE, useExisting: CampaignSendSource },
      // Replies written in the inbox leave through the same OutboundSender (INB-04, ADR-0066).
      InboxReplySource,
      { provide: REPLY_SOURCE, useExisting: InboxReplySource },
      EmailStatusWriter,
      BounceProcessor,
      OutboundSender,
      SendJobs,
      CampaignScheduler,
      // Inbox sync's producer, also used by the `inbox-sync-lag` reconciler (ADR-0063).
      InboxJobs,
    ];
    return { module: SendingModule, global: true, providers, exports: providers };
  }
}

/**
 * What replies mean, shared by api and worker (INB-02, INB-03, ADR-0065): campaigns'
 * InboundEffects (stop on reply, out-of-office pause), the automatic actions of a classified
 * reply, its emails and people's corrections. Requires ComplianceModule (unsubscribe) and
 * PlatformServicesModule.
 */
@Module({})
export class InboxModule {
  static forRoot(): DynamicModule {
    const providers = [
      CampaignsInbound,
      { provide: INBOUND_EFFECTS, useExisting: CampaignsInbound },
      LeadStageWriter,
      ReplyEvents,
      ReplyActions,
      ReplyNotifier,
      ReplyReviewService,
      // The unified inbox (INB-01, INB-04, INB-05, ADR-0066).
      ConversationsService,
      {
        provide: MEMBER_REMOVAL_HOOK,
        inject: [ConversationsService, MemberNotifications],
        useFactory: (...list: MemberRemovalHook[]): MemberRemovalHook[] => list,
      },
      ReplyJobs,
      ReplyStateReader,
      RepliesService,
      SuggestionsService,
    ];
    return { module: InboxModule, global: true, providers, exports: providers };
  }
}

/**
 * Worker-only inbox sync (SND-04, ADR-0063): the dispatcher and per-mailbox sync, the inbound
 * processor, and the reply classifier (INB-02, ADR-0065). Requires InboxModule, AiModule,
 * MailboxesModule (the reader), SendingModule (the BounceProcessor) and ComplianceModule
 * (unsubscribes by mailto reply).
 */
@Module({})
export class InboxSyncModule {
  static forRoot(): DynamicModule {
    const providers = [InboundProcessor, InboxSync, ReplyClassifier, ReplySuggester];
    return { module: InboxSyncModule, global: true, providers, exports: providers };
  }
}

/** Worker side of the ICP Strategist. Requires AiModule and IcpModule. */
@Module({})
export class IcpWorkerModule {
  static forRoot(): DynamicModule {
    const providers = [IcpGenerationRunner];
    return { module: IcpWorkerModule, global: true, providers, exports: providers };
  }
}

/**
 * Provider framework and BYOK connections (ADR-0044): the ProviderCaller wrapper, the credential
 * vault, the shared breaker, metering, provenance (prospecting's DataSourceRecorder behind the
 * PROVENANCE_SINK port) and the connection lifecycle. Shared by api and worker; requires
 * RedisModule and PlatformServicesModule.
 */
@Module({})
export class IntegrationsModule {
  static forRoot(): DynamicModule {
    const providers = [
      CredentialVault,
      SharedCircuitBreaker,
      ProviderCallRecorder,
      {
        provide: PROVIDER_TRANSPORTS,
        inject: [APP_CONFIG],
        useFactory: (env: BaseServerEnv) =>
          createProviderTransports(
            env.INTEGRATIONS_MODE,
            `LeadGenAgent/1.0 (+${new URL('/bot', env.APP_ORIGIN).href})`,
            path.join(env.FILE_STORAGE_DIR ?? DEFAULT_FILE_STORAGE_DIR, 'fake-stripe'),
          ),
      },
      { provide: PROVENANCE_SINK, useClass: DataSourceRecorder },
      {
        provide: PLATFORM_CREDENTIALS,
        inject: [APP_CONFIG],
        useFactory: (env: BaseServerEnv) => platformCredentialsFromEnv(env),
      },
      ProviderCaller,
      ConnectionsService,
      MailboxCredentials,
      DataProviderAccess,
      WebhookInbox,
    ];
    return { module: IntegrationsModule, global: true, providers, exports: providers };
  }
}

/**
 * Subscriptions, payments and credit packs, shared by api and worker (BIL-01 to BIL-06,
 * ADR-0069): checkout and plan changes, verified webhooks, the sync with the payment provider,
 * the hourly and nightly upkeep, and what a workspace deletion means for its plan. Requires
 * IntegrationsModule, PlatformServicesModule and QueueModule.
 */
@Module({})
export class BillingModule {
  static forRoot(): DynamicModule {
    const providers = [
      {
        provide: PAYMENTS_CONFIG,
        inject: [APP_CONFIG],
        useFactory: (env: BaseServerEnv) => paymentsConfigFromEnv(env),
      },
      { provide: WORKSPACE_BILLING_STORE, useClass: WorkspaceBillingWriter },
      { provide: PLAN_USAGE, useClass: PlanUsageCounter },
      Payments,
      PlanCredits,
      BillingNotices,
      UsageAlerts,
      BillingJobs,
      SubscriptionSync,
      BillingQueries,
      BillingService,
      BillingWebhooks,
      BillingLifecycle,
      { provide: WORKSPACE_LIFECYCLE_HOOKS, useExisting: BillingLifecycle },
      BillingUpkeep,
      FakeStripeDelivery,
    ];
    return { module: BillingModule, global: true, providers, exports: providers };
  }
}

/**
 * Prospecting, shared by api and worker (ADR-0047): the discovery job producer, the
 * suppression check used at admission and the suppression writer (ADR-0051). Requires
 * QueueModule.
 */
@Module({})
export class ProspectingModule {
  static forRoot(): DynamicModule {
    const providers = [
      DiscoveryJobs,
      ImportJobs,
      SuppressionChecker,
      SuppressionWriter,
      // Shared since lead refill (ADR-0064) starts discovery runs from the worker.
      DiscoveryQueries,
      DiscoveryService,
    ];
    return { module: ProspectingModule, global: true, providers, exports: providers };
  }
}

/**
 * Erasure and data subject requests, shared by api and worker (CMP-04, ADR-0059): the
 * participants each owning module contributes, assembled in a fixed order, the erasure
 * service, the hash-only erasure journal and the access-export read model. Requires
 * PlatformServicesModule and ProspectingModule (the suppression writer).
 */
@Module({})
export class ComplianceModule {
  static forRoot(): DynamicModule {
    const participants = [
      OutreachHistoryErasure,
      ComplianceErasure,
      CampaignsErasure,
      VerificationErasure,
      ProspectingErasure,
    ];
    const providers = [
      ...participants,
      {
        provide: ERASURE_PARTICIPANTS,
        inject: participants,
        useFactory: (...list: ErasureParticipant[]): ErasureParticipant[] => list,
      },
      ErasureService,
      ErasureJournal,
      ErasureReapplyService,
      DsarExportQueries,
      // Unsubscribe (SND-05, ADR-0062): the participants of each owning module, in this order.
      CampaignsOptOut,
      EmailEventsOptOut,
      {
        provide: OPT_OUT_PARTICIPANTS,
        inject: [CampaignsOptOut, EmailEventsOptOut],
        useFactory: (...list: OptOutParticipant[]): OptOutParticipant[] => list,
      },
      UnsubscribeService,
    ];
    return { module: ComplianceModule, global: true, providers, exports: providers };
  }
}

/**
 * Worker side of discovery (DISC-03): the runner. Requires IntegrationsModule,
 * ProspectingModule and BusinessProfileModule (plan limits).
 */
@Module({})
export class DiscoveryWorkerModule {
  static forRoot(): DynamicModule {
    const providers = [DiscoveryRunner, ImportRunner];
    return { module: DiscoveryWorkerModule, global: true, providers, exports: providers };
  }
}

/**
 * Verification and enrichment, shared by api and worker (ENR-01 to ENR-04 basic, ADR-0050): the
 * verification requests and auto-verify listeners, and the job producers. EnrichmentService
 * (API only: it answers with the dashboard read model) is in IdentityModule. Requires
 * ProspectingModule and BusinessProfileModule (credits).
 */
@Module({})
export class EnrichmentModule {
  static forRoot(): DynamicModule {
    const providers = [VerificationJobs, VerificationService, EnrichmentJobs, AutoResearch];
    return { module: EnrichmentModule, global: true, providers, exports: providers };
  }
}

/**
 * Worker side of verification and enrichment: the batch runners. Requires AiModule,
 * WebsiteAnalystModule (the page fetcher) and EnrichmentModule.
 */
@Module({})
export class EnrichmentWorkerModule {
  static forRoot(): DynamicModule {
    const providers = [VerificationRunner, EnrichmentRunner];
    return { module: EnrichmentWorkerModule, global: true, providers, exports: providers };
  }
}

/**
 * Lead scoring, shared by api and worker (SCO-01, ADR-0052): the `score.lead` producer and the
 * listeners that queue it. Requires QueueModule and DomainEventsModule.
 */
@Module({})
export class ScoringModule {
  static forRoot(): DynamicModule {
    const providers = [ScoringJobs, ScoringTriggers];
    return { module: ScoringModule, global: true, providers, exports: providers };
  }
}

/**
 * Worker side of notifications (NOT-01, NOT-02, ADR-0067): the daily digest, and the listener for
 * finished jobs, which only end in the worker. Requires DomainEventsModule and QueueModule.
 */
@Module({})
export class NotificationsWorkerModule {
  static forRoot(): DynamicModule {
    const providers = [DigestService, JobFinishedListener];
    return { module: NotificationsWorkerModule, global: true, providers, exports: providers };
  }
}

/**
 * Analytics rollups and the figures read through them (ADR-0068), shared by api (reads, canceled
 * meetings) and worker (`analytics.rollup`, changed classifications). Requires DatabaseModule only.
 */
@Module({})
export class AnalyticsModule {
  static forRoot(): DynamicModule {
    const providers = [AnalyticsInvalidation, AnalyticsRollup, EventStats];
    return { module: AnalyticsModule, global: true, providers, exports: providers };
  }
}

/** Meetings logged by hand, API only (MTG-02, ADR-0067). Requires InboxModule. */
@Module({})
export class MeetingsModule {
  static forRoot(): DynamicModule {
    const providers = [MeetingQueries, MeetingsService];
    return { module: MeetingsModule, global: true, providers, exports: providers };
  }
}

/** Worker side of lead scoring: the batch runner. Requires ScoringModule. */
@Module({})
export class ScoringWorkerModule {
  static forRoot(): DynamicModule {
    const providers = [ScoringRunner];
    return { module: ScoringWorkerModule, global: true, providers, exports: providers };
  }
}

/**
 * Mailboxes, shared by api and worker (MBX-01 to MBX-06, ADR-0053, ADR-0054): the mailbox provider
 * (SMTP/IMAP, or the fake in fake mode), the DNS resolver (Valkey-cached), the DNS checker, the
 * status writer, the job producer, the OAuth client and token refresh, and member-removal
 * ownership. Requires RedisModule, QueueModule, PlatformServicesModule
 * and IntegrationsModule (MailboxCredentials).
 */
@Module({})
export class MailboxesModule {
  static forRoot(): DynamicModule {
    const providers = [
      {
        provide: MAILBOX_PROVIDER,
        inject: [APP_CONFIG, FILE_STORAGE],
        useFactory: (env: BaseServerEnv, files: FileStorage) =>
          env.INTEGRATIONS_MODE === 'fake'
            ? // The fake's sent mail is a file, so it survives a worker crash (Gate 3 chaos).
              new FakeMailboxProvider(
                new FileSentStore(files),
                env.FAKE_MAILBOX_LATENCY_MS,
                new FileInboxStore(files),
              )
            : new SmtpImapProvider({ hostPolicy: publicMailHostPolicy() }),
      },
      {
        provide: MAIL_DNS_RESOLVER,
        inject: [APP_CONFIG, REDIS],
        useFactory: (env: BaseServerEnv, redis: Redis) =>
          env.INTEGRATIONS_MODE === 'fake'
            ? new FakeMailDnsResolver()
            : new NodeMailDnsResolver(redis, valkeyKey(env, 'dns'), env.MAIL_DNS_SERVERS),
      },
      {
        provide: MAILBOX_OAUTH_SETTINGS,
        inject: [APP_CONFIG],
        useFactory: (env: BaseServerEnv) => mailboxOAuthSettingsFromEnv(env),
      },
      MailboxJobs,
      MailboxStatusWriter,
      DomainDnsChecker,
      OAuthMailboxClient,
      MailboxTokens,
      MailboxOwnership,
      MailboxReader,
    ];
    return { module: MailboxesModule, global: true, providers, exports: providers };
  }
}
