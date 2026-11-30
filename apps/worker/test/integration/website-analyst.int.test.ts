import { randomBytes } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { QUEUE_NAMES } from '@lga/contracts';
import {
  AgentRunRecorder,
  type AnalysisJobRef,
  AnalysisJobs,
  AnalysisRunner,
  CrawledPageContentPurgeReconciler,
  createTenantClient,
  loadWorkerEnv,
  PrismaService,
  QueueRegistry,
  syncCatalogs,
  WebsiteAnalysisStuckReconciler,
} from '@lga/core';
import { sleep } from '@lga/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';

/**
 * Website Analyst end to end on real PostgreSQL and Valkey (PRD BIZ-02, BIZ-03): the crawl reads
 * a built-in fixture site (fake mode), the extraction runs `website.extract` through
 * AiActionPipeline with the fake provider, and the merge keeps user edits.
 */
describe('Website Analyst worker', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  let runner: AnalysisRunner;
  let workspaceId: string;
  let otherWorkspaceId: string;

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
    runner = app.get(AnalysisRunner);
    await syncCatalogs(prisma);
    await app.get(QueueRegistry).get(QUEUE_NAMES.website).drain(true);
    const make = (name: string) =>
      prisma.workspace.create({
        data: { name, slug: `wa-it-${randomBytes(4).toString('hex')}`, planKey: 'trial' },
      });
    workspaceId = (await make('Analyst Tenant')).id;
    otherWorkspaceId = (await make('Other Tenant')).id;
  });

  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: { in: [workspaceId, otherWorkspaceId] } } });
    await app.get(QueueRegistry).get(QUEUE_NAMES.website).drain(true);
    await app.close();
  });

  async function profileFor(host: string, ws = workspaceId) {
    return prisma.businessProfile.create({
      data: {
        workspaceId: ws,
        name: host.split('.')[0]!,
        websiteUrl: `https://${host}/`,
        domain: `${host}-${randomBytes(2).toString('hex')}`,
        status: 'ANALYZING',
      },
    });
  }

  async function analysisFor(profileId: string, extra: { creditsMilli?: number } = {}) {
    const analysis = await prisma.websiteAnalysis.create({
      data: {
        workspaceId,
        businessProfileId: profileId,
        creditsMilli: extra.creditsMilli ?? 0,
        ...(extra.creditsMilli ? { creditReservationId: 'stub_test' } : {}),
      },
    });
    const agentRunId = await app.get(AgentRunRecorder).create(prisma, {
      workspaceId,
      agentType: 'WEBSITE_ANALYST',
      entity: { type: 'website_analysis', id: analysis.id },
      createdByUserId: null,
    });
    await prisma.websiteAnalysis.update({ where: { id: analysis.id }, data: { agentRunId } });
    const ref: AnalysisJobRef = {
      workspaceId,
      analysisId: analysis.id,
      actorUserId: null,
      requestId: 'it',
    };
    return { id: analysis.id, agentRunId, ref };
  }

  /** Drive the runner directly: pause the queue so the live worker does not race the test. */
  async function paused(fn: () => Promise<void>) {
    const queue = app.get(QueueRegistry).get(QUEUE_NAMES.website);
    await queue.pause();
    try {
      await fn();
    } finally {
      await queue.drain(true);
      await queue.resume();
    }
  }

  async function waitFor(analysisId: string, statuses: string[]) {
    for (let i = 0; i < 240; i++) {
      const row = await prisma.websiteAnalysis.findUniqueOrThrow({ where: { id: analysisId } });
      if (statuses.includes(row.status)) return row;
      await sleep(250);
    }
    throw new Error(`analysis ${analysisId} did not reach ${statuses.join('/')} in time`);
  }

  it('crawls, extracts and fills the profile through the website queue', async () => {
    const profile = await profileFor('northwind-analytics.example');
    const run = await analysisFor(profile.id);
    await app.get(AnalysisJobs).enqueue('crawl', run.ref);

    const done = await waitFor(run.id, ['COMPLETED', 'FAILED']);
    expect(done).toMatchObject({ status: 'COMPLETED', errorCode: null });
    expect(done.pagesFetched).toBeGreaterThanOrEqual(5);
    expect(done.contentPurgeAfter!.getTime() - done.finishedAt!.getTime()).toBe(
      90 * 24 * 3600 * 1000,
    );

    const pages = await prisma.crawledPage.findMany({ where: { analysisId: run.id } });
    expect(pages).toHaveLength(done.pagesFetched);
    expect(pages.map((p) => new URL(p.url).pathname)).toEqual(
      expect.arrayContaining(['/', '/product', '/pricing']),
    );
    expect(pages.some((p) => p.url.includes('/login'))).toBe(false);

    const filled = await prisma.businessProfile.findUniqueOrThrow({ where: { id: profile.id } });
    expect(filled.status).toBe('DRAFT');
    expect(filled.summary).toContain('Northwind Analytics');
    expect(filled.industriesServed).toContain('Grocery');
    expect(filled.lastAnalyzedAt).not.toBeNull();
    const offerings = await prisma.offering.findMany({
      where: { businessProfileId: profile.id },
      orderBy: { sortOrder: 'asc' },
    });
    expect(offerings.map((o) => o.name)).toEqual([
      'Forecast Studio',
      'Replenishment Planner',
      'Markdown Optimizer',
    ]);
    expect(offerings.every((o) => o.origin === 'AI')).toBe(true);
    const proof = filled.proofPoints as Array<{ sourceUrl: string }>;
    expect(proof[0]?.sourceUrl).toBe('https://northwind-analytics.example/customers');

    // The analysis completes first; the agent run's last steps are recorded right after.
    let agent = await prisma.agentRun.findUniqueOrThrow({ where: { id: run.agentRunId } });
    for (let i = 0; i < 40 && agent.status !== 'SUCCEEDED'; i++) {
      await sleep(250);
      agent = await prisma.agentRun.findUniqueOrThrow({ where: { id: run.agentRunId } });
    }
    expect(agent.status).toBe('SUCCEEDED');
    expect((agent.steps as Array<{ status: string }>).map((s) => s.status)).toEqual([
      'SUCCEEDED',
      'SUCCEEDED',
      'SUCCEEDED',
      'SUCCEEDED',
    ]);
    const aiRun = await prisma.aiRun.findFirstOrThrow({ where: { agentRunId: run.agentRunId } });
    expect(aiRun).toMatchObject({
      taskKey: 'website.extract',
      status: 'SUCCESS',
      workspaceId,
      entityId: run.id,
    });
    // The prompt text is never stored, only its structure and hashes.
    expect(JSON.stringify(aiRun.requestPayload)).not.toContain('Forecast Studio');

    // Redelivered jobs are no-ops.
    await expect(runner.crawl(run.ref)).resolves.toBe('skipped');
    await expect(runner.extract(run.ref, { finalAttempt: true })).resolves.toBe('skipped');
    // Tenant isolation of the new tables.
    expect(await createTenantClient(prisma, otherWorkspaceId).crawledPage.count()).toBe(0);
    expect(await createTenantClient(prisma, otherWorkspaceId).agentRun.count()).toBe(0);
  });

  it('keeps user edits and user offerings when the site is re-analysed (BIZ-03 AC2)', () =>
    paused(async () => {
      const profile = await profileFor('lumen-hr.example');
      const first = await analysisFor(profile.id);
      expect(await runner.crawl(first.ref)).toBe('next');
      expect(await runner.extract(first.ref, { finalAttempt: true })).toBe('completed');

      await prisma.businessProfile.update({
        where: { id: profile.id },
        data: { summary: 'Our own words.', editedFields: ['summary'] },
      });
      await prisma.offering.create({
        data: {
          workspaceId,
          businessProfileId: profile.id,
          type: 'SERVICE',
          name: 'HR Consulting',
          origin: 'USER',
          sortOrder: 99,
        },
      });

      // Same site, same pages: the previous extraction is reused, no LLM call, no charge.
      const unchanged = await analysisFor(profile.id, { creditsMilli: 20_000 });
      await runner.crawl(unchanged.ref);
      expect(await runner.extract(unchanged.ref, { finalAttempt: true })).toBe('completed');
      const reused = await prisma.websiteAnalysis.findUniqueOrThrow({
        where: { id: unchanged.id },
      });
      expect((reused.extraction as { reusedFromAnalysisId?: string }).reusedFromAnalysisId).toBe(
        first.id,
      );
      expect(reused.creditsMilli).toBe(0);
      expect(await prisma.aiRun.count({ where: { agentRunId: unchanged.agentRunId } })).toBe(0);

      // Changed content: a new extraction is merged, the user's summary and offering stay.
      const changed = await analysisFor(profile.id);
      await runner.crawl(changed.ref);
      await prisma.crawledPage.updateMany({
        where: { analysisId: changed.id, pageType: 'HOME' },
        data: {
          contentText: 'Lumen HR now does payroll for teams.\n## Industries we serve\n- Logistics',
          contentHash: 'f'.repeat(64),
        },
      });
      await prisma.crawledPage.deleteMany({
        where: { analysisId: changed.id, pageType: { not: 'HOME' } },
      });
      expect(await runner.extract(changed.ref, { finalAttempt: true })).toBe('completed');

      const after = await prisma.businessProfile.findUniqueOrThrow({ where: { id: profile.id } });
      expect(after.summary).toBe('Our own words.');
      expect(after.industriesServed).toEqual(['Logistics']);
      const offerings = await prisma.offering.findMany({
        where: { businessProfileId: profile.id },
      });
      expect(offerings.find((o) => o.name === 'HR Consulting')?.archivedAt).toBeNull();
      // AI offerings the new pages no longer mention are archived, never deleted.
      const archived = offerings.filter((o) => o.origin === 'AI' && o.archivedAt);
      expect(archived.map((o) => o.name).sort()).toEqual([
        'Onboarding',
        'Performance Reviews',
        'Time Off',
      ]);
    }));

  it.each([
    ['unknown-company.example', 'SITE_UNREACHABLE'],
    ['shell-app.example', 'SITE_UNREADABLE'],
  ])('fails %s with %s, no AI call, profile FAILED', (host, code) =>
    paused(async () => {
      const profile = await profileFor(host);
      const run = await analysisFor(profile.id);
      expect(await runner.crawl(run.ref)).toBe('failed');
      const row = await prisma.websiteAnalysis.findUniqueOrThrow({ where: { id: run.id } });
      expect(row).toMatchObject({ status: 'FAILED', errorCode: code });
      expect(row.errorMessage).toBeTruthy();
      expect(
        (await prisma.businessProfile.findUniqueOrThrow({ where: { id: profile.id } })).status,
      ).toBe('FAILED');
      expect(await prisma.aiRun.count({ where: { agentRunId: run.agentRunId } })).toBe(0);
      const agent = await prisma.agentRun.findUniqueOrThrow({ where: { id: run.agentRunId } });
      expect(agent.status).toBe('FAILED');
      expect(
        (agent.steps as Array<{ key: string; errorCode: string | null }>).find(
          (s) => s.key === 'crawl',
        )?.errorCode,
      ).toBe(code);
    }),
  );

  it('reconciles a lost enqueue and times out a stuck analysis', async () => {
    const queue = app.get(QueueRegistry).get(QUEUE_NAMES.website);
    const lost = await analysisFor((await profileFor('pinecrest-accounting.example')).id);
    const stuck = await analysisFor((await profileFor('orbit-fleet.example')).id);
    await prisma.$executeRaw`UPDATE website_analyses SET updated_at = now() - interval '3 minutes' WHERE id = ${lost.id}::uuid`;
    await prisma.$executeRaw`UPDATE website_analyses SET status = 'CRAWLING', updated_at = now() - interval '31 minutes' WHERE id = ${stuck.id}::uuid`;
    await queue.pause();
    try {
      const result = await app.get(WebsiteAnalysisStuckReconciler).run();
      expect(result.acted).toBeGreaterThanOrEqual(2);
      expect(await queue.getJob(`crawl_${lost.id}`)).toBeDefined();
      const timedOut = await prisma.websiteAnalysis.findUniqueOrThrow({ where: { id: stuck.id } });
      expect(timedOut).toMatchObject({ status: 'FAILED', errorCode: 'TIMEOUT' });
    } finally {
      await queue.drain(true);
      await queue.resume();
    }
  });

  it('purges page text after the retention period, keeping the metadata', () =>
    paused(async () => {
      const profile = await profileFor('tidal-packaging.example');
      const run = await analysisFor(profile.id);
      await runner.crawl(run.ref);
      await prisma.websiteAnalysis.update({
        where: { id: run.id },
        data: { contentPurgeAfter: new Date(Date.now() - 1000) },
      });
      const result = await app.get(CrawledPageContentPurgeReconciler).run();
      expect(result.acted).toBeGreaterThan(0);
      const pages = await prisma.crawledPage.findMany({ where: { analysisId: run.id } });
      expect(pages.length).toBeGreaterThan(0);
      expect(
        pages.every((p) => p.contentText === null && p.contentHash.length === 64 && p.url),
      ).toBe(true);
    }));
});
