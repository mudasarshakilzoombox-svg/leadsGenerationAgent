import { randomBytes } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ATTESTATION_TEXTS, JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import {
  AuditService,
  CampaignLeadRefillReconciler,
  CampaignsService,
  DataProviderAccess,
  LeadRunJobs,
  LeadRunQueries,
  DiscoveryService,
  LeadRunAdvancer,
  loadWorkerEnv,
  monthlyRefillUse,
  createTenantClient,
  PrismaService,
  QueueRegistry,
  QuickStartService,
  SharedCircuitBreaker,
  syncCatalogs,
  WorkspaceAccessService,
} from '@lga/core';
import { sleep } from '@lga/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';

const DAY = 86_400_000;
const MINUTE = 60_000;
const QUEUES = [
  QUEUE_NAMES.discovery,
  QUEUE_NAMES.verification,
  QUEUE_NAMES.scoring,
  QUEUE_NAMES.enrichment,
  QUEUE_NAMES.ai,
];

/**
 * Campaign lead runs on real PostgreSQL and Valkey with the fake providers (PRD CAM-13, CAM-14;
 * ADR-0064): Quick start from an estimate to step-1 drafts through the queues, then each stage
 * on its own (the PREPARING wait and timeout, tiers, a user who lost access, no credits at the
 * draft stage, a closed campaign, a tapped ICP, idempotent replays) and the refill reconciler
 * (starts only when an Active campaign runs low, never budgets above the monthly cap).
 */
describe('Campaign lead runs', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  let advancer: LeadRunAdvancer;
  let workspaceId: string;
  let ownerId: string;
  let memberId: string;
  let profileId: string;
  let icpId: string;
  let companyId: string;
  const suffix = randomBytes(4).toString('hex');
  const meta = { requestId: 'lead-runs-it' };
  let seq = 0;
  const extraUsers: string[] = [];

  async function until(label: string, done: () => Promise<boolean>, seconds = 150) {
    for (let i = 0; i < seconds * 4; i++) {
      if (await done()) return;
      await sleep(250);
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  const access = (userId = ownerId) => app.get(WorkspaceAccessService).forUser(userId, workspaceId);

  async function setCredits(credits: number) {
    await prisma.creditGrant.updateMany({
      where: { workspaceId },
      data: { remainingMillicredits: BigInt(credits * 1000) },
    });
  }

  async function campaign(
    status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED' = 'DRAFT',
    settings: object = {},
  ) {
    const c = await prisma.campaign.create({
      data: {
        workspaceId,
        businessProfileId: profileId,
        icpId,
        name: `Campaign ${++seq}`,
        createdByUserId: ownerId,
        status,
        settings,
        dailyCap: 20,
      },
    });
    await prisma.campaignStep.create({
      data: {
        workspaceId,
        campaignId: c.id,
        stepOrder: 1,
        intent: 'INTRO',
        delayDays: 0,
        threadMode: 'NEW_THREAD',
      },
    });
    return c.id;
  }

  /** A finished discovery run with one lead per tier given (null tier = unscored). */
  async function discoveryRun(
    tiers: Array<'A' | 'B' | 'C' | null>,
    opts: { scorePending?: number; status?: 'COMPLETED' | 'RUNNING' | 'FAILED' } = {},
  ) {
    const run = await prisma.discoveryRun.create({
      data: {
        workspaceId,
        businessProfileId: profileId,
        icpId,
        provider: 'hunter',
        credentialSource: 'PLATFORM',
        status: opts.status ?? 'COMPLETED',
        resultsNew: tiers.length,
        queryPlan: {},
      },
    });
    for (const [i, tier] of tiers.entries()) {
      const email = `p${++seq}-${suffix}@acme-leadruns.test`;
      const contact = await prisma.contact.create({
        data: {
          workspaceId,
          companyId,
          firstName: `P${i}`,
          fullName: `P${i} Person`,
          title: 'Head of Support',
          email,
          emailNormalized: email,
          emailStatus: 'VALID',
          country: 'GB',
          lawfulBasis: 'LEGITIMATE_INTEREST',
          source: 'DISCOVERY',
        },
      });
      await prisma.lead.create({
        data: {
          workspaceId,
          contactId: contact.id,
          icpId,
          tier,
          discoveryRunId: run.id,
          scoreRequestedAt: i < (opts.scorePending ?? 0) ? new Date() : null,
        },
      });
    }
    return run.id;
  }

  async function leadRun(
    campaignId: string,
    discoveryRunId: string,
    opts: {
      kind?: 'QUICK_START' | 'REFILL';
      status?: 'FINDING' | 'PREPARING' | 'ENROLLING' | 'DRAFTING';
      tiers?: string[];
      preparingSince?: Date;
      actorUserId?: string;
    } = {},
  ) {
    return (
      await prisma.campaignLeadRun.create({
        data: {
          workspaceId,
          campaignId,
          discoveryRunId,
          kind: opts.kind ?? 'QUICK_START',
          status: opts.status ?? 'FINDING',
          actorUserId: opts.actorUserId ?? ownerId,
          tiers: opts.tiers ?? ['A', 'B'],
          preparingSince: opts.preparingSince ?? null,
          creditBudget: opts.kind === 'REFILL' ? 30 : null,
        },
      })
    ).id;
  }

  const runRow = (id: string) => prisma.campaignLeadRun.findUniqueOrThrow({ where: { id } });

  const refillSetting = (over: Record<string, unknown> = {}) => ({
    leadRefill: {
      enabled: true,
      monthlyCreditCap: 300,
      tiers: ['A', 'B'],
      enabledByUserId: ownerId,
      credentialSource: 'PLATFORM',
      enabledAt: new Date().toISOString(),
      stoppedReason: null,
      stoppedAt: null,
      ...over,
    },
  });

  const refillOf = async (campaignId: string) => {
    const c = await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } });
    return (c.settings as { leadRefill?: { enabled: boolean; stoppedReason: string | null } })
      .leadRefill;
  };

  beforeAll(async () => {
    const env = loadWorkerEnv({
      ...process.env,
      APP_ENV: 'test',
      LOG_LEVEL: 'warn',
      INTEGRATIONS_MODE: 'fake',
      AI_DISABLED: 'false',
      HEARTBEAT_INTERVAL_MS: '60000',
    });
    app = await Test.createTestingModule({
      imports: [WorkerModule.forRoot(env, { healthServer: false })],
    }).compile();
    await app.init();
    prisma = app.get(PrismaService);
    advancer = app.get(LeadRunAdvancer);
    await syncCatalogs(prisma);
    for (const provider of ['hunter', 'millionverifier'])
      await app.get(SharedCircuitBreaker).reset(provider);
    for (const q of QUEUES) await app.get(QueueRegistry).get(q).drain(true);

    const user = (key: string, name: string) =>
      prisma.user.create({
        data: {
          email: `${key}-${suffix}@fixture.test`,
          emailNormalized: `${key}-${suffix}@fixture.test`,
          emailVerifiedAt: new Date(),
          name,
        },
      });
    ownerId = (await user('lr-owner', 'Sam Lee')).id;
    memberId = (await user('lr-member', 'Ira Moss')).id;
    workspaceId = (
      await prisma.workspace.create({
        data: {
          name: 'Lead runs',
          slug: `lead-runs-${suffix}`,
          planKey: 'trial',
          status: 'ACTIVE',
          settings: { autoVerify: true, autoResearch: false },
          members: {
            create: [
              { userId: ownerId, roleKey: 'OWNER' },
              { userId: memberId, roleKey: 'MEMBER' },
            ],
          },
        },
      })
    ).id;
    await prisma.creditGrant.create({
      data: {
        workspaceId,
        source: 'PLAN',
        grantedMillicredits: 400_000n,
        remainingMillicredits: 400_000n,
        expiresAt: new Date(Date.now() + 30 * DAY),
      },
    });
    profileId = (
      await prisma.businessProfile.create({
        data: {
          workspaceId,
          name: 'Brightdesk',
          websiteUrl: 'https://brightdesk.test/',
          domain: `brightdesk-${suffix}.test`,
          status: 'READY',
          summary: 'Brightdesk is a help desk for mid-size SaaS support teams.',
          valueProposition: 'Answer tickets faster with AI-suggested replies.',
        },
      })
    ).id;
    icpId = (
      await prisma.icp.create({
        data: {
          workspaceId,
          businessProfileId: profileId,
          name: 'Support and sales leaders',
          status: 'ACTIVE',
          painPoints: ['Ticket backlogs'],
          firmographics: { industries: ['Software'], countries: ['US', 'GB'] },
        },
      })
    ).id;
    await prisma.targetSegment.create({
      data: {
        workspaceId,
        icpId,
        name: 'Support leaders',
        titleKeywords: ['Head of Customer Support', 'Support'],
      },
    });
    companyId = (
      await prisma.company.create({
        data: { workspaceId, name: 'Acme Health', domain: `acme-leadruns-${suffix}.test` },
      })
    ).id;
    await prisma.inboxConnection.create({
      data: {
        workspaceId,
        ownerUserId: ownerId,
        provider: 'SMTP_IMAP',
        status: 'CONNECTED',
        emailAddress: `sam-${suffix}@brightdesk.test`,
        emailNormalized: `sam-${suffix}@brightdesk.test`,
        displayName: 'Sam Lee',
        dailyLimit: 30,
      },
    });
  }, 60_000);

  afterAll(async () => {
    const queues = QUEUES.map((name) => app.get(QueueRegistry).get(name));
    for (const queue of queues) {
      await queue.pause();
      await queue.drain(true);
    }
    for (let i = 0; i < 240; i++) {
      const active = await Promise.all(queues.map((q) => q.getActiveCount()));
      if (active.every((n) => n === 0)) break;
      await sleep(250);
    }
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId, ...extraUsers] } } });
    for (const queue of queues) await queue.resume();
    await app.close();
  }, 180_000);

  it('Quick start: from the estimate to step-1 drafts through the queues', async () => {
    // The fake provider's contacts have no country: the warning-countries attestation covers
    // them (CMP-02), as an Owner would accept it on Settings → Compliance.
    await prisma.workspace.update({
      where: { id: workspaceId },
      data: {
        settings: {
          autoVerify: true,
          autoResearch: false,
          complianceAttestations: {
            WARNING_COUNTRIES: {
              attestedByUserId: ownerId,
              attestedAt: new Date().toISOString(),
              textVersion: ATTESTATION_TEXTS.WARNING_COUNTRIES.version,
            },
          },
        },
      },
    });
    const owner = await access();
    const planned = await app.get(DiscoveryService).create(owner, { icpId }, meta);
    await app
      .get(DiscoveryService)
      .update(owner, planned.id, { plan: { ...planned.plan, maxCompanies: 3 } });

    // The API serves Quick start; the worker context has every dependency it needs.
    const quickStart = new QuickStartService(
      app.get(CampaignsService),
      app.get(DiscoveryService),
      app.get(LeadRunJobs),
      new LeadRunQueries(app.get(DataProviderAccess)),
      app.get(AuditService),
    );
    const result = await quickStart.start(
      owner,
      {
        name: 'Support leaders, quick start',
        businessProfileId: profileId,
        icpId,
        discoveryRunId: planned.id,
        tiers: ['A', 'B', 'C', 'UNSCORED'],
        confirmed: true,
      },
      meta,
    );
    const campaignId = result.campaignId;
    const senders = await prisma.campaignMailbox.count({ where: { workspaceId, campaignId } });
    expect(senders).toBe(1);

    // Discovery runs on the fake provider; the finished event moves the run to PREPARING.
    await until('discovery', async () => {
      const d = await prisma.discoveryRun.findUniqueOrThrow({ where: { id: planned.id } });
      return ['COMPLETED', 'FAILED', 'CANCELED'].includes(d.status);
    });
    expect(
      await prisma.discoveryRun.findUniqueOrThrow({
        where: { id: planned.id },
        select: { status: true, errorCode: true, errorMessage: true },
      }),
    ).toMatchObject({ status: 'COMPLETED' });
    await until('preparing', async () =>
      ['PREPARING', 'ENROLLING', 'DRAFTING', 'DONE', 'FAILED'].includes(
        (await runRow(result.run.id)).status,
      ),
    );
    const db = createTenantClient(prisma, workspaceId);
    // Auto-verify and scoring finish, then the 60 s poll is brought forward.
    await until('verified and scored', async () => {
      const pending = await db.lead.count({
        where: {
          workspaceId,
          discoveryRunId: planned.id,
          OR: [
            { scoreRequestedAt: { not: null } },
            { contact: { emailStatus: 'UNVERIFIED', email: { not: null } } },
            { contact: { verificationRequestedAt: { not: null } } },
          ],
        },
      });
      return pending === 0;
    });
    const queue = app.get(QueueRegistry).get(QUEUE_NAMES.discovery);
    for (const job of await queue.getDelayed()) {
      if (job.name === JOB_NAMES.campaignLeadRun) await job.promote();
    }
    await until('done', async () =>
      ['DONE', 'FAILED'].includes((await runRow(result.run.id)).status),
    );

    const run = await runRow(result.run.id);
    expect(run).toMatchObject({ status: 'DONE', failureCode: null });
    expect(run.found).toBeGreaterThan(0);
    expect(run.enrolled).toBeGreaterThan(0);
    expect(run.draftsQueued).toBe(run.enrolled);
    const recipients = await prisma.campaignRecipient.count({ where: { workspaceId, campaignId } });
    expect(recipients).toBe(run.enrolled);
    // The audit entry follows the status change, so it can arrive a moment later.
    await until('quick start and finish audited', async () => {
      const rows = await prisma.auditLog.findMany({
        where: { workspaceId, targetId: campaignId },
        select: { action: true },
      });
      const actions = rows.map((a) => a.action);
      return ['campaign.quick_started', 'campaign.lead_run_finished'].every((a) =>
        actions.includes(a),
      );
    });
  }, 240_000);

  describe('stages driven by hand', () => {
    beforeAll(async () => {
      // No job advances a run behind the test's back.
      for (const q of [QUEUE_NAMES.discovery, QUEUE_NAMES.ai]) {
        const queue = app.get(QueueRegistry).get(q);
        await queue.pause();
        await queue.drain(true);
      }
    });

    it('waits in PREPARING for scoring, then enrolls the chosen tiers and drafts them', async () => {
      const campaignId = await campaign();
      const runId = await discoveryRun(['A', 'B', 'C', null], { scorePending: 1 });
      const id = await leadRun(campaignId, runId);

      expect(await advancer.advance(workspaceId, id)).toBe('waiting');
      expect(await runRow(id)).toMatchObject({ status: 'PREPARING', found: 4 });
      expect(await advancer.advance(workspaceId, id)).toBe('waiting');
      expect((await runRow(id)).status).toBe('PREPARING');

      await prisma.lead.updateMany({
        where: { workspaceId, discoveryRunId: runId },
        data: { scoreRequestedAt: null },
      });
      expect(await advancer.advance(workspaceId, id)).toBe('done');
      const run = await runRow(id);
      expect(run).toMatchObject({ status: 'DONE', enrolled: 2, draftsQueued: 2 });
      expect(run.finishedAt).not.toBeNull();

      // Replays change nothing.
      expect(await advancer.advance(workspaceId, id)).toBe('skipped');
      expect(await prisma.campaignRecipient.count({ where: { workspaceId, campaignId } })).toBe(2);
      expect(
        await prisma.messageDraft.count({
          where: { workspaceId, recipient: { campaignId }, status: { not: 'SUPERSEDED' } },
        }),
      ).toBe(2);
    });

    it('stops waiting after 30 minutes and enrolls what is ready', async () => {
      const campaignId = await campaign();
      const runId = await discoveryRun(['A', 'A'], { scorePending: 2 });
      const id = await leadRun(campaignId, runId, {
        status: 'PREPARING',
        tiers: ['A', 'UNSCORED'],
        preparingSince: new Date(Date.now() - 31 * MINUTE),
      });
      expect(await advancer.advance(workspaceId, id)).toBe('done');
      expect(await runRow(id)).toMatchObject({ status: 'DONE', enrolled: 2 });
    });

    it('a stage is safe to repeat after a crash between enroll and the status move', async () => {
      const campaignId = await campaign();
      const runId = await discoveryRun(['A', 'B']);
      const id = await leadRun(campaignId, runId, { status: 'ENROLLING' });
      expect(await advancer.advance(workspaceId, id)).toBe('done');
      // As if the move had been lost: run the enrolling and drafting stages again.
      await prisma.campaignLeadRun.update({ where: { id }, data: { status: 'ENROLLING' } });
      expect(await advancer.advance(workspaceId, id)).toBe('done');
      expect(await runRow(id)).toMatchObject({ status: 'DONE', enrolled: 2, draftsQueued: 2 });
      expect(await prisma.campaignRecipient.count({ where: { workspaceId, campaignId } })).toBe(2);
      expect(
        await prisma.messageDraft.count({
          where: { workspaceId, recipient: { campaignId }, status: { not: 'SUPERSEDED' } },
        }),
      ).toBe(2);
    });

    it('fails with ACTOR_NO_ACCESS when the user left, and a refill stops', async () => {
      const outsider = await prisma.user.create({
        data: {
          email: `lr-gone-${suffix}@fixture.test`,
          emailNormalized: `lr-gone-${suffix}@fixture.test`,
          name: 'Gone',
        },
      });
      const campaignId = await campaign('ACTIVE', refillSetting({ enabledByUserId: outsider.id }));
      const runId = await discoveryRun(['A']);
      const id = await leadRun(campaignId, runId, {
        kind: 'REFILL',
        status: 'ENROLLING',
        actorUserId: outsider.id,
      });
      expect(await advancer.advance(workspaceId, id)).toBe('failed');
      expect(await runRow(id)).toMatchObject({ status: 'FAILED', failureCode: 'ACTOR_NO_ACCESS' });
      expect(await refillOf(campaignId)).toMatchObject({ stoppedReason: 'ACTOR_NO_ACCESS' });
      expect(await prisma.campaignRecipient.count({ where: { workspaceId, campaignId } })).toBe(0);
      extraUsers.push(outsider.id);
    });

    it('a Member without the permission to write drafts fails at the draft stage', async () => {
      const campaignId = await campaign();
      const runId = await discoveryRun(['A']);
      const id = await leadRun(campaignId, runId, { status: 'DRAFTING', actorUserId: memberId });
      // Members may generate drafts; take the permission away by making them read-only.
      await prisma.workspaceMember.updateMany({
        where: { workspaceId, userId: memberId },
        data: { roleKey: 'READ_ONLY' },
      });
      try {
        expect(await advancer.advance(workspaceId, id)).toBe('failed');
        expect(await runRow(id)).toMatchObject({ failureCode: 'ACTOR_NO_ACCESS' });
      } finally {
        await prisma.workspaceMember.updateMany({
          where: { workspaceId, userId: memberId },
          data: { roleKey: 'MEMBER' },
        });
      }
    });

    it('fails with NO_CREDITS when drafts cannot be paid for; the leads stay enrolled', async () => {
      const campaignId = await campaign();
      const runId = await discoveryRun(['A', 'B']);
      const id = await leadRun(campaignId, runId, { status: 'ENROLLING' });
      await setCredits(0);
      try {
        expect(await advancer.advance(workspaceId, id)).toBe('failed');
      } finally {
        await setCredits(400);
      }
      expect(await runRow(id)).toMatchObject({
        status: 'FAILED',
        failureCode: 'NO_CREDITS',
        enrolled: 2,
      });
      expect(await prisma.campaignRecipient.count({ where: { workspaceId, campaignId } })).toBe(2);
    });

    it('ends with CAMPAIGN_UNAVAILABLE when the campaign was archived', async () => {
      const campaignId = await campaign('ARCHIVED');
      const runId = await discoveryRun(['A']);
      const id = await leadRun(campaignId, runId);
      expect(await advancer.advance(workspaceId, id)).toBe('failed');
      expect(await runRow(id)).toMatchObject({ failureCode: 'CAMPAIGN_UNAVAILABLE' });
    });

    it('ends with DISCOVERY_FAILED and leaves a running discovery alone', async () => {
      const campaignId = await campaign();
      const running = await leadRun(campaignId, await discoveryRun([], { status: 'RUNNING' }));
      expect(await advancer.advance(workspaceId, running)).toBe('waiting');
      expect((await runRow(running)).status).toBe('FINDING');
      const row = await runRow(running);
      await prisma.campaignLeadRun.update({
        where: { id: running },
        data: { status: 'CANCELED', finishedAt: new Date() },
      });
      // A search left running would keep the refill reconciler off this ICP.
      await prisma.discoveryRun.update({
        where: { id: row.discoveryRunId },
        data: { status: 'COMPLETED', finishedAt: new Date() },
      });

      const failed = await leadRun(campaignId, await discoveryRun([], { status: 'FAILED' }));
      expect(await advancer.advance(workspaceId, failed)).toBe('failed');
      expect(await runRow(failed)).toMatchObject({ failureCode: 'DISCOVERY_FAILED' });
    });

    it('a refill that adds fewer than 5 leads turns refill off (ICP_TAPPED)', async () => {
      const campaignId = await campaign('ACTIVE', refillSetting());
      const runId = await discoveryRun(['A', 'B']);
      const id = await leadRun(campaignId, runId, { kind: 'REFILL', status: 'ENROLLING' });
      expect(await advancer.advance(workspaceId, id)).toBe('done');
      expect(await runRow(id)).toMatchObject({ status: 'DONE', enrolled: 2, draftsQueued: 2 });
      expect(await refillOf(campaignId)).toMatchObject({
        enabled: false,
        stoppedReason: 'ICP_TAPPED',
      });
      const stopped = await prisma.auditLog.count({
        where: { workspaceId, targetId: campaignId, action: 'campaign.lead_refill_stopped' },
      });
      expect(stopped).toBe(1);
    });

    describe('refill reconciler', () => {
      async function activeWithSender(cap: number) {
        const campaignId = await campaign('ACTIVE', refillSetting({ monthlyCreditCap: cap }));
        const mailbox = await prisma.inboxConnection.findFirstOrThrow({ where: { workspaceId } });
        await prisma.campaignMailbox.create({
          data: { workspaceId, campaignId, inboxConnectionId: mailbox.id },
        });
        return campaignId;
      }

      const refillRuns = (campaignId: string) =>
        prisma.campaignLeadRun.findMany({
          where: { workspaceId, campaignId, kind: 'REFILL' },
          orderBy: { createdAt: 'asc' },
        });

      async function finishDiscovery(campaignId: string) {
        // The discovery queue is paused: end the search by hand so the ICP is free again.
        const runs = await refillRuns(campaignId);
        await prisma.discoveryRun.updateMany({
          where: {
            id: { in: runs.map((r) => r.discoveryRunId) },
            status: { in: ['QUEUED', 'RUNNING'] },
          },
          data: { status: 'COMPLETED', finishedAt: new Date() },
        });
        await prisma.campaignLeadRun.updateMany({
          where: { campaignId, status: { notIn: ['DONE', 'FAILED', 'CANCELED'] } },
          data: { status: 'DONE', finishedAt: new Date() },
        });
      }

      it('starts one refill for a low Active campaign and never budgets above the cap', async () => {
        const cap = 100;
        const campaignId = await activeWithSender(cap);
        const reconciler = app.get(CampaignLeadRefillReconciler);

        await reconciler.run();
        let runs = await refillRuns(campaignId);
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({
          status: 'FINDING',
          actorUserId: ownerId,
          tiers: ['A', 'B'],
        });
        expect(runs[0]!.creditBudget).toBeGreaterThan(0);
        expect(runs[0]!.creditBudget).toBeLessThanOrEqual(cap);
        const discovery = await prisma.discoveryRun.findUniqueOrThrow({
          where: { id: runs[0]!.discoveryRunId },
        });
        expect(['QUEUED', 'RUNNING']).toContain(discovery.status);

        // An open run: no second refill.
        await reconciler.run();
        expect(await refillRuns(campaignId)).toHaveLength(1);

        // Later refills in the month only use what is left of the cap.
        for (let i = 0; i < 4; i++) {
          await finishDiscovery(campaignId);
          await reconciler.run();
        }
        runs = await refillRuns(campaignId);
        const used = await monthlyRefillUse(
          createTenantClient(prisma, workspaceId),
          workspaceId,
          campaignId,
          new Date(),
        );
        expect(used).toBeLessThanOrEqual(cap);
        expect(runs.reduce((s, r) => s + (r.creditBudget ?? 0), 0)).toBe(used);
        await finishDiscovery(campaignId);
      });

      it('leaves a campaign that has enough leads, is not Active, or has refill off', async () => {
        const enough = await activeWithSender(300);
        const runId = await discoveryRun(['A', 'A', 'A', 'A', 'A', 'A']);
        const leads = await prisma.lead.findMany({ where: { workspaceId, discoveryRunId: runId } });
        // 60 waiting leads against at most 2 days of a 20/day cap.
        for (let i = 0; i < 10; i++) {
          for (const lead of leads) {
            const contact = await prisma.contact.findUniqueOrThrow({
              where: { id: lead.contactId },
            });
            const email = `w${i}-${contact.email}`;
            const copy = await prisma.contact.create({
              data: {
                workspaceId,
                companyId,
                fullName: contact.fullName,
                email,
                emailNormalized: email,
                emailStatus: 'VALID',
                lawfulBasis: 'LEGITIMATE_INTEREST',
                source: 'DISCOVERY',
              },
            });
            const l = await prisma.lead.create({
              data: { workspaceId, contactId: copy.id, icpId, tier: 'A', scoreRequestedAt: null },
            });
            await prisma.campaignRecipient.create({
              data: { workspaceId, campaignId: enough, leadId: l.id, contactId: copy.id },
            });
          }
        }
        const paused = await campaign('DRAFT', refillSetting());
        const off = await activeWithSender(300);
        await prisma.campaign.update({
          where: { id: off },
          data: { settings: refillSetting({ enabled: false }) },
        });

        await app.get(CampaignLeadRefillReconciler).run();
        for (const id of [enough, paused, off]) expect(await refillRuns(id)).toHaveLength(0);
      });

      it('turns refill off when the user who enabled it may no longer find leads', async () => {
        const campaignId = await activeWithSender(300);
        await prisma.campaign.update({
          where: { id: campaignId },
          data: { settings: refillSetting({ enabledByUserId: memberId }) },
        });
        await prisma.workspaceMember.updateMany({
          where: { workspaceId, userId: memberId },
          data: { roleKey: 'READ_ONLY' },
        });
        try {
          await app.get(CampaignLeadRefillReconciler).run();
        } finally {
          await prisma.workspaceMember.updateMany({
            where: { workspaceId, userId: memberId },
            data: { roleKey: 'MEMBER' },
          });
        }
        expect(await refillRuns(campaignId)).toHaveLength(0);
        expect(await refillOf(campaignId)).toMatchObject({
          enabled: false,
          stoppedReason: 'ACTOR_NO_ACCESS',
        });
      });
    });
  });
});
