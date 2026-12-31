import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { JOB_NAMES, JobEnvelopeSchema, QUEUE_NAMES, type QueueName } from '@lga/contracts';
import {
  APP_CONFIG,
  closeRedis,
  createJobEnvelope,
  createRedis,
  DigestService,
  jobId,
  NotificationDeliveryService,
  QueueRegistry,
  queuePrefix,
  reportError,
  type ValkeyClient,
  type WorkerEnv,
} from '@lga/core';
import { type Job, UnrecoverableError, Worker } from 'bullmq';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { BillingProcessor } from '../processors/billing.processor.js';
import { AnalyticsProcessor } from '../processors/analytics.processor.js';
import { AiSelftestProcessor } from '../processors/ai-selftest.processor.js';
import { CampaignSchedulerProcessor } from '../processors/campaign-scheduler.processor.js';
import { EmailSendProcessor } from '../processors/email-send.processor.js';
import { InboxProcessor } from '../processors/inbox.processor.js';
import { ReplySuggestProcessor } from '../processors/reply-suggest.processor.js';
import { HeartbeatProcessor } from '../processors/heartbeat.processor.js';
import { DiscoveryProcessor } from '../processors/discovery.processor.js';
import { EnrichmentProcessor } from '../processors/enrichment.processor.js';
import { DraftProcessor } from '../processors/draft.processor.js';
import { IcpProcessor } from '../processors/icp.processor.js';
import { ScoringProcessor } from '../processors/scoring.processor.js';
import { VerificationProcessor } from '../processors/verification.processor.js';
import { WebsiteProcessor } from '../processors/website.processor.js';
import {
  MaintenanceProcessor,
  RECONCILE_INTERVAL_MS,
} from '../processors/maintenance.processor.js';

/** Base concurrency per queue (06-background-jobs §2), scaled by WORKER_CONCURRENCY_FACTOR. */
const BASE_CONCURRENCY: Record<QueueName, number> = {
  [QUEUE_NAMES.system]: 1,
  [QUEUE_NAMES.notifications]: 2,
  [QUEUE_NAMES.ai]: 2,
  [QUEUE_NAMES.maintenance]: 1,
  [QUEUE_NAMES.website]: 2,
  [QUEUE_NAMES.discovery]: 2,
  [QUEUE_NAMES.verification]: 2,
  [QUEUE_NAMES.enrichment]: 2,
  [QUEUE_NAMES.scoring]: 2,
  // One tick at a time (it also holds a Valkey lock); sends are short and mostly waiting on I/O.
  [QUEUE_NAMES.campaignScheduler]: 1,
  [QUEUE_NAMES.emailSend]: 4,
  // One mailbox per job (with its own Valkey lock); reads mostly wait on the provider.
  [QUEUE_NAMES.inbox]: 4,
  // One pass at a time, one workspace after the other.
  [QUEUE_NAMES.analytics]: 1,
  // Short and per event; the per-workspace lock keeps one workspace's events in line.
  [QUEUE_NAMES.webhooks]: 2,
  [QUEUE_NAMES.billing]: 1,
};

/** The scheduler tick runs every minute (06-background-jobs §2). */
const SCHEDULE_TICK_MS = 60_000;
const INBOX_DISPATCH_MS = 60_000;
/** Every 15 minutes, so half-hour time zones also get their digest at 07:00 (ADR-0067). */
const DIGEST_DISPATCH_MS = 15 * 60_000;

/** Hourly for what changed; nightly at 01:00 UTC for the last 3 days and the check (11 §4). */
const ROLLUP_PASSES = [
  { pass: 'hourly', pattern: '10 * * * *' },
  { pass: 'nightly', pattern: '0 1 * * *' },
] as const;

/** Missed runs are harmless: each pass looks for what is due (ADR-0069). */
const BILLING_PASSES = [
  { id: 'billing-trial-expiry', name: JOB_NAMES.billingTrialExpiry, pattern: '5 * * * *' },
  { id: 'billing-period-rollover', name: JOB_NAMES.billingPeriodRollover, pattern: '20 * * * *' },
  { id: 'billing-usage-alerts', name: JOB_NAMES.billingUsageAlerts, pattern: '35 * * * *' },
  { id: 'billing-reconcile', name: JOB_NAMES.billingReconcile, pattern: '30 2 * * *' },
] as const;

/**
 * Owns the BullMQ workers and repeatable schedules of this process.
 * Job payloads are validated against the shared envelope before any handler runs.
 */
@Injectable()
export class WorkerRuntime implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly workers: Worker[] = [];
  private connection: ValkeyClient | undefined;

  constructor(
    @Inject(APP_CONFIG) private readonly env: WorkerEnv,
    private readonly queues: QueueRegistry,
    private readonly heartbeat: HeartbeatProcessor,
    private readonly notifications: NotificationDeliveryService,
    private readonly digest: DigestService,
    private readonly aiSelftest: AiSelftestProcessor,
    private readonly maintenance: MaintenanceProcessor,
    private readonly website: WebsiteProcessor,
    private readonly icp: IcpProcessor,
    private readonly drafts: DraftProcessor,
    private readonly discovery: DiscoveryProcessor,
    private readonly verification: VerificationProcessor,
    private readonly enrichment: EnrichmentProcessor,
    private readonly scoring: ScoringProcessor,
    private readonly scheduler: CampaignSchedulerProcessor,
    private readonly emailSend: EmailSendProcessor,
    private readonly inbox: InboxProcessor,
    private readonly replySuggest: ReplySuggestProcessor,
    private readonly analytics: AnalyticsProcessor,
    private readonly billing: BillingProcessor,
    @InjectPinoLogger(WorkerRuntime.name) private readonly logger: PinoLogger,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    this.connection = createRedis(this.env.VALKEY_URL, 'queue-worker');
    this.startWorker(QUEUE_NAMES.system, (job) => this.processSystem(job));
    this.startWorker(QUEUE_NAMES.notifications, (job) => this.processNotifications(job));
    this.startWorker(QUEUE_NAMES.ai, (job) => this.processAi(job));
    this.startWorker(QUEUE_NAMES.maintenance, (job) =>
      this.maintenance.handle(job.name, JobEnvelopeSchema.parse(job.data)),
    );
    this.startWorker(QUEUE_NAMES.website, (job, token) => this.website.handle(job, token));
    this.startWorker(QUEUE_NAMES.discovery, (job, token) => this.discovery.handle(job, token));
    this.startWorker(QUEUE_NAMES.verification, (job, token) =>
      this.verification.handle(job, token),
    );
    this.startWorker(QUEUE_NAMES.enrichment, (job, token) => this.enrichment.handle(job, token));
    this.startWorker(QUEUE_NAMES.scoring, (job, token) => this.scoring.handle(job, token));
    this.startWorker(QUEUE_NAMES.campaignScheduler, (job) => this.scheduler.handle(job));
    this.startWorker(QUEUE_NAMES.emailSend, (job) =>
      this.emailSend.handle(job, JobEnvelopeSchema.parse(job.data)),
    );
    this.startWorker(QUEUE_NAMES.inbox, (job) =>
      this.inbox.handle(job, JobEnvelopeSchema.parse(job.data)),
    );
    this.startWorker(QUEUE_NAMES.analytics, (job) => this.analytics.handle(job));
    this.startWorker(QUEUE_NAMES.webhooks, (job) => this.billing.handleWebhook(job));
    this.startWorker(QUEUE_NAMES.billing, (job) => this.billing.handleUpkeep(job));
    await this.registerSchedules();
  }

  /** True when every worker is running (used by readiness). */
  allRunning(): boolean {
    return this.workers.length > 0 && this.workers.every((worker) => worker.isRunning());
  }

  async onApplicationShutdown(): Promise<void> {
    this.logger.info('Stopping workers (finishing active jobs)');
    await Promise.allSettled(this.workers.map((worker) => worker.close()));
    if (this.connection) await closeRedis(this.connection);
  }

  private startWorker(
    queue: QueueName,
    handler: (job: Job, token?: string) => Promise<unknown>,
  ): void {
    const concurrency = Math.max(
      1,
      Math.round(BASE_CONCURRENCY[queue] * this.env.WORKER_CONCURRENCY_FACTOR),
    );
    const worker = new Worker(queue, handler, {
      connection: this.connection!,
      prefix: queuePrefix(this.env),
      concurrency,
      removeOnComplete: { age: 86_400, count: 1_000 },
      removeOnFail: { age: 14 * 86_400 },
    });
    worker.on('failed', (job, error) => {
      this.logger.error(
        { queue, jobId: job?.id, job: job?.name, attempt: job?.attemptsMade, err: error },
        'Job failed',
      );
      // Report only the final failure (retries exhausted), with ids for correlation.
      const finalAttempt = !job || job.attemptsMade >= (job.opts.attempts ?? 1);
      if (finalAttempt) {
        reportError(error, {
          queue,
          jobName: job?.name,
          jobId: job?.id,
          workspaceId: (job?.data as { workspaceId?: string | null } | undefined)?.workspaceId,
        });
      }
    });
    worker.on('error', (error) => this.logger.error({ queue, err: error }, 'Worker error'));
    this.workers.push(worker);
    this.logger.info({ queue, concurrency }, 'Worker started');
  }

  private async processSystem(job: Job): Promise<void> {
    const envelope = JobEnvelopeSchema.parse(job.data);
    switch (job.name) {
      case JOB_NAMES.systemHeartbeat:
        await this.heartbeat.handle(envelope);
        return;
      default:
        throw new UnrecoverableError(`Unknown job "${job.name}" on queue ${QUEUE_NAMES.system}`);
    }
  }

  /** `notify.email`, `notify.digest`: system email. Errors are retried with backoff (attempts set by the producer). */
  private async processNotifications(job: Job): Promise<void> {
    const envelope = JobEnvelopeSchema.parse(job.data);
    switch (job.name) {
      case JOB_NAMES.notifyEmail:
        await this.notifications.deliver(envelope);
        return;
      case JOB_NAMES.notifyDigestDispatch:
        await this.digest.dispatch();
        return;
      case JOB_NAMES.notifyDigest:
        await this.digest.deliver(envelope);
        return;
      default:
        throw new UnrecoverableError(
          `Unknown job "${job.name}" on queue ${QUEUE_NAMES.notifications}`,
        );
    }
  }

  /** AI jobs: every call goes through AiActionPipeline (AGENTS.md rules 7 and 10). */
  private async processAi(job: Job): Promise<void> {
    const envelope = JobEnvelopeSchema.parse(job.data);
    switch (job.name) {
      case JOB_NAMES.aiSelftest:
        await this.aiSelftest.handle(envelope);
        return;
      case JOB_NAMES.icpGenerate:
        await this.icp.handle(job, envelope);
        return;
      case JOB_NAMES.draftGenerate:
        await this.drafts.handle(job, envelope);
        return;
      case JOB_NAMES.replySuggest:
        await this.replySuggest.handle(job, envelope);
        return;
      default:
        throw new UnrecoverableError(`Unknown job "${job.name}" on queue ${QUEUE_NAMES.ai}`);
    }
  }

  private async registerSchedules(): Promise<void> {
    const queue = this.queues.get(QUEUE_NAMES.system);
    const data = createJobEnvelope({
      workspaceId: null,
      requestId: 'scheduler',
      actorUserId: null,
      entity: { type: 'system', id: 'heartbeat' },
    });
    // Idempotent: schedulers are owned by code and re-upserted at every start.
    await queue.upsertJobScheduler(
      'system-heartbeat',
      { every: this.env.HEARTBEAT_INTERVAL_MS },
      { name: JOB_NAMES.systemHeartbeat, data, opts: { removeOnComplete: { count: 100 } } },
    );
    // Reconcilers: every 5 minutes, system context (06-background-jobs §9).
    await this.queues.get(QUEUE_NAMES.maintenance).upsertJobScheduler(
      'maintenance-reconcile',
      { every: RECONCILE_INTERVAL_MS },
      {
        name: JOB_NAMES.reconcileSweep,
        data: createJobEnvelope({
          workspaceId: null,
          requestId: 'scheduler',
          actorUserId: null,
          entity: { type: 'system', id: 'reconcile' },
        }),
        opts: { removeOnComplete: { count: 200 }, removeOnFail: { age: 14 * 86_400 } },
      },
    );
    // Send scheduler: every minute, no retries (the next tick is the retry; SND-01, ADR-0060).
    await this.queues.get(QUEUE_NAMES.campaignScheduler).upsertJobScheduler(
      'campaign-schedule-tick',
      { every: SCHEDULE_TICK_MS },
      {
        name: JOB_NAMES.campaignScheduleTick,
        data: createJobEnvelope({
          workspaceId: null,
          requestId: 'scheduler',
          actorUserId: null,
          entity: { type: 'system', id: 'schedule-tick' },
        }),
        opts: { attempts: 1, removeOnComplete: { count: 100 }, removeOnFail: { age: 7 * 86_400 } },
      },
    );
    // Inbox sync dispatcher: every minute picks the mailboxes due (SND-04, ADR-0063).
    await this.queues.get(QUEUE_NAMES.inbox).upsertJobScheduler(
      'inbox-sync-dispatch',
      { every: INBOX_DISPATCH_MS },
      {
        name: JOB_NAMES.inboxSyncDispatch,
        data: createJobEnvelope({
          workspaceId: null,
          requestId: 'scheduler',
          actorUserId: null,
          entity: { type: 'system', id: 'inbox-sync-dispatch' },
        }),
        opts: { attempts: 1, removeOnComplete: { count: 100 }, removeOnFail: { age: 7 * 86_400 } },
      },
    );
    // Daily digest of replies needing attention: who passed 07:00 (NOT-02, ADR-0067).
    await this.queues.get(QUEUE_NAMES.notifications).upsertJobScheduler(
      'notify-digest-dispatch',
      { every: DIGEST_DISPATCH_MS },
      {
        name: JOB_NAMES.notifyDigestDispatch,
        data: createJobEnvelope({
          workspaceId: null,
          requestId: 'scheduler',
          actorUserId: null,
          entity: { type: 'system', id: 'digest-dispatch' },
        }),
        opts: { attempts: 1, removeOnComplete: { count: 100 }, removeOnFail: { age: 7 * 86_400 } },
      },
    );
    // Analytics rollups (ADR-0068): pages stay exact between runs, so a missed run only costs speed.
    for (const { pass, pattern } of ROLLUP_PASSES) {
      await this.queues.get(QUEUE_NAMES.analytics).upsertJobScheduler(
        `analytics-rollup-${pass}`,
        { pattern, tz: 'UTC' },
        {
          name: JOB_NAMES.analyticsRollup,
          data: createJobEnvelope({
            workspaceId: null,
            requestId: 'scheduler',
            actorUserId: null,
            entity: { type: 'system', id: 'analytics-rollup' },
            args: { pass },
          }),
          opts: {
            attempts: 1,
            removeOnComplete: { count: 100 },
            removeOnFail: { age: 7 * 86_400 },
          },
        },
      );
    }
    // Billing clock: trials, monthly credits, comparison with the payment provider (ADR-0069).
    for (const { id, name, pattern } of BILLING_PASSES) {
      await this.queues.get(QUEUE_NAMES.billing).upsertJobScheduler(
        id,
        { pattern, tz: 'UTC' },
        {
          name,
          data: createJobEnvelope({
            workspaceId: null,
            requestId: 'scheduler',
            actorUserId: null,
            entity: { type: 'system', id },
          }),
          opts: {
            attempts: 1,
            removeOnComplete: { count: 100 },
            removeOnFail: { age: 7 * 86_400 },
          },
        },
      );
    }
    // One immediate heartbeat so readiness turns green right after start.
    await queue.add(JOB_NAMES.systemHeartbeat, data, {
      jobId: jobId('heartbeat', 'boot', Date.now()),
      removeOnComplete: true,
    });
  }
}
