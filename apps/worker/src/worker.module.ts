import { type DynamicModule, Module } from '@nestjs/common';
import {
  AdminModule,
  AiModule,
  AppConfigModule,
  BusinessProfileModule,
  DomainEventsModule,
  CampaignsModule,
  BillingModule,
  CampaignsWorkerModule,
  IcpModule,
  IcpWorkerModule,
  DatabaseModule,
  LoggingModule,
  MaintenanceModule,
  PlatformServicesModule,
  QueueModule,
  RedisModule,
  WebsiteAnalystModule,
  type WorkerEnv,
  IntegrationsModule,
  ComplianceModule,
  ProspectingModule,
  DiscoveryWorkerModule,
  EnrichmentModule,
  EnrichmentWorkerModule,
  ScoringModule,
  NotificationsWorkerModule,
  ScoringWorkerModule,
  MailboxesModule,
  SendingModule,
  AnalyticsModule,
  InboxModule,
  InboxSyncModule,
} from '@lga/core';
import { HealthServer } from './health/health-server.js';
import { WorkerHealthService } from './health/worker-health.service.js';
import { AiSelftestProcessor } from './processors/ai-selftest.processor.js';
import { CampaignSchedulerProcessor } from './processors/campaign-scheduler.processor.js';
import { EmailSendProcessor } from './processors/email-send.processor.js';
import { InboxProcessor } from './processors/inbox.processor.js';
import { BillingProcessor } from './processors/billing.processor.js';
import { AnalyticsProcessor } from './processors/analytics.processor.js';
import { ReplySuggestProcessor } from './processors/reply-suggest.processor.js';
import { HeartbeatProcessor } from './processors/heartbeat.processor.js';
import { MaintenanceProcessor } from './processors/maintenance.processor.js';
import { DiscoveryProcessor } from './processors/discovery.processor.js';
import { EnrichmentProcessor } from './processors/enrichment.processor.js';
import { DraftProcessor } from './processors/draft.processor.js';
import { IcpProcessor } from './processors/icp.processor.js';
import { ScoringProcessor } from './processors/scoring.processor.js';
import { VerificationProcessor } from './processors/verification.processor.js';
import { WebsiteProcessor } from './processors/website.processor.js';
import { WorkerRuntime } from './runtime/worker-runtime.js';

@Module({})
export class WorkerModule {
  static forRoot(env: WorkerEnv, options: { healthServer?: boolean } = {}): DynamicModule {
    return {
      module: WorkerModule,
      imports: [
        AppConfigModule.forRoot(env),
        LoggingModule.forRoot('worker'),
        DatabaseModule.forRoot(),
        RedisModule.forRoot(),
        QueueModule.forRoot(),
        PlatformServicesModule.forRoot(),
        AiModule.forRoot(),
        BusinessProfileModule.forRoot(),
        WebsiteAnalystModule.forRoot(),
        DomainEventsModule.forRoot(),
        IcpModule.forRoot(),
        IntegrationsModule.forRoot(),
        ProspectingModule.forRoot(),
        ComplianceModule.forRoot(),
        IcpWorkerModule.forRoot(),
        DiscoveryWorkerModule.forRoot(),
        EnrichmentModule.forRoot(),
        EnrichmentWorkerModule.forRoot(),
        ScoringModule.forRoot(),
        ScoringWorkerModule.forRoot(),
        NotificationsWorkerModule.forRoot(),
        MailboxesModule.forRoot(),
        CampaignsModule.forRoot(),
        BillingModule.forRoot(),
        AdminModule.forRoot(),
        CampaignsWorkerModule.forRoot(),
        SendingModule.forRoot(),
        AnalyticsModule.forRoot(),
        InboxModule.forRoot(),
        InboxSyncModule.forRoot(),
        MaintenanceModule.forRoot(),
      ],
      providers: [
        HeartbeatProcessor,
        AiSelftestProcessor,
        MaintenanceProcessor,
        WebsiteProcessor,
        IcpProcessor,
        DraftProcessor,
        DiscoveryProcessor,
        VerificationProcessor,
        EnrichmentProcessor,
        ScoringProcessor,
        CampaignSchedulerProcessor,
        EmailSendProcessor,
        InboxProcessor,
        ReplySuggestProcessor,
        AnalyticsProcessor,
        BillingProcessor,
        WorkerRuntime,
        WorkerHealthService,
        ...(options.healthServer === false ? [] : [HealthServer]),
      ],
      exports: [WorkerHealthService, WorkerRuntime],
    };
  }
}
