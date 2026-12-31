import { randomBytes } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import {
  createJobEnvelope,
  jobId,
  loadWorkerEnv,
  PrismaService,
  QueueRegistry,
  ReconcilerRunner,
  syncCatalogs,
  workspacePurgeJobId,
} from '@lga/core';
import { sleep } from '@lga/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';

/**
 * PRD WS-07 / ADR-0038 through the real `maintenance` queue: a `reconcile.sweep` finds the
 * workspace whose restore window ended and enqueues `workspace.purge`, which deletes it.
 */
describe('maintenance queue against real infrastructure', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  const created: string[] = [];

  beforeAll(async () => {
    const env = loadWorkerEnv({
      ...process.env,
      APP_ENV: 'test',
      LOG_LEVEL: 'warn',
      INTEGRATIONS_MODE: 'fake',
      HEARTBEAT_INTERVAL_MS: '60000',
    });
    const moduleRef = await Test.createTestingModule({
      imports: [WorkerModule.forRoot(env, { healthServer: false })],
    }).compile();
    app = moduleRef;
    await app.init();
    prisma = app.get(PrismaService);
    await syncCatalogs(prisma);
  });

  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: { in: created } } });
    await app.close();
  });

  async function workspace(label: string, purgeAfter: Date | null) {
    const ws = await prisma.workspace.create({
      data: {
        name: `Maintenance ${label}`,
        slug: `maint-it-${randomBytes(4).toString('hex')}`,
        planKey: 'trial',
        ...(purgeAfter
          ? {
              status: 'PENDING_DELETION',
              statusBeforeDeletion: 'TRIALING',
              deletionRequestedAt: new Date(),
              purgeAfter,
            }
          : {}),
      },
    });
    created.push(ws.id);
    await prisma.company.create({
      data: { workspaceId: ws.id, name: `Co ${label}`, domain: `${ws.slug}.example` },
    });
    return ws.id;
  }

  it('lists its reconcilers', () => {
    expect(app.get(ReconcilerRunner).keys()).toEqual([
      'workspace-purge-due',
      'ai-run-payload-purge',
      'website-analysis-stuck',
      'crawled-page-content-purge',
      'icp-generation-stuck',
      'provider-credential-reencrypt',
      'provider-calls-purge',
      'credit-reservations-stale',
      'credit-trial-grant-missing',
      'webhook-events-pending',
      'webhook-events-purge',
      'billing-archives-purge',
      'notification-email-pending',
      'notifications-purge',
      'discovery-run-stuck',
      'import-stuck',
      'import-files-purge',
      'records-deleted-purge',
      'verification-auto',
      'verification-requests-stale',
      'email-verifications-retention',
      'enrichment-requests-stale',
      'research-facts-expired',
      'scoring-pending',
      'mailbox-health-due',
      'sending-domain-dns-due',
      'mailbox-throttle-resume',
      'mailbox-token-refresh-due',
      'draft-generation-stuck',
      'draft-generation-due',
      'draft-generation-resume',
      'erasure-journal-pending',
      'dsar-address-purge',
      'email-send-stuck',
      'email-send-orphans',
      'campaign-auto-pause-resume',
      'workspace-standing-flag',
      'support-sessions-expired',
      'inbox-sync-lag',
      'reply-classification-missing',
      'reply-task-notify',
      'reply-send-pending',
      'reply-suggestion-stuck',
      'campaign-lead-runs',
      'campaign-lead-refill',
    ]);
  });

  it('sweeps, enqueues the purge of due workspaces only, and the purge job deletes them', async () => {
    const due = await workspace('due', new Date(Date.now() - 60_000));
    const notDue = await workspace('not-due', new Date(Date.now() + 86_400_000));
    const queue = app.get(QueueRegistry).get(QUEUE_NAMES.maintenance);

    await queue.add(
      JOB_NAMES.reconcileSweep,
      createJobEnvelope({
        workspaceId: null,
        requestId: 'it-maintenance',
        actorUserId: null,
        entity: { type: 'system', id: 'reconcile' },
      }),
      { jobId: jobId('it-reconcile', Date.now()), attempts: 1 },
    );

    let gone = false;
    for (let i = 0; i < 120 && !gone; i++) {
      await sleep(250);
      gone = (await prisma.workspace.findUnique({ where: { id: due } })) === null;
    }
    expect(gone).toBe(true);
    expect(await prisma.company.count({ where: { workspaceId: due } })).toBe(0);

    // The workspace still inside its window is untouched and got no purge job.
    expect(await prisma.workspace.findUnique({ where: { id: notDue } })).toMatchObject({
      status: 'PENDING_DELETION',
    });
    expect(await queue.getJob(workspacePurgeJobId(notDue))).toBeUndefined();
    expect(
      await prisma.auditLog.findFirst({ where: { action: 'workspace.purged', targetId: due } }),
    ).not.toBeNull();
  });

  it('the analytics queue rolls up new events (ADR-0068)', async () => {
    const id = await workspace('rollup', null);
    const mailbox = await prisma.inboxConnection.create({
      data: {
        workspaceId: id,
        provider: 'SMTP_IMAP',
        emailAddress: `rollup-${id.slice(-6)}@maint.example`,
        emailNormalized: `rollup-${id.slice(-6)}@maint.example`,
      },
    });
    await prisma.messageEvent.create({
      data: {
        workspaceId: id,
        inboxConnectionId: mailbox.id,
        type: 'SENT',
        dedupeKey: `rollup-${id}`,
        occurredAt: new Date(Date.now() - 2 * 86_400_000),
      },
    });
    const queue = app.get(QueueRegistry).get(QUEUE_NAMES.analytics);
    const stats = () => prisma.mailboxDailyStat.findMany({ where: { workspaceId: id } });
    for (const pass of ['hourly', 'nightly']) {
      const job = await queue.add(
        JOB_NAMES.analyticsRollup,
        createJobEnvelope({
          workspaceId: null,
          requestId: 'it-rollup',
          actorUserId: null,
          entity: { type: 'system', id: 'analytics' },
          args: { pass },
        }),
        { jobId: jobId('it-rollup', pass, Date.now()), attempts: 1 },
      );
      let state = '';
      for (let i = 0; i < 120 && state !== 'completed' && state !== 'failed'; i++) {
        await sleep(250);
        state = await job.getState();
      }
      expect(state, pass).toBe('completed');
      // The second pass writes the same row again.
      expect(await stats()).toEqual([
        expect.objectContaining({ inboxConnectionId: mailbox.id, sent: 1, hardBounced: 0 }),
      ]);
    }
  });
});
