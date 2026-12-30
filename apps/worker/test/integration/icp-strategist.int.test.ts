import { randomBytes } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { QUEUE_NAMES } from '@lga/contracts';
import {
  AgentRunRecorder,
  createTenantClient,
  IcpGenerationRunner,
  IcpGenerationStuckReconciler,
  IcpJobs,
  loadWorkerEnv,
  PrismaService,
  QueueRegistry,
  syncCatalogs,
} from '@lga/core';
import { sleep } from '@lga/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';

/**
 * ICP Strategist end to end on real PostgreSQL and Valkey (PRD ICP-01): `icp.generate` runs
 * through AiActionPipeline (fake provider), normalises the proposals and persists DRAFT ICPs.
 */
describe('ICP Strategist worker', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let profileId: string;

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
    await syncCatalogs(prisma);
    await app.get(QueueRegistry).get(QUEUE_NAMES.ai).drain(true);
    const make = (name: string) =>
      prisma.workspace.create({
        data: { name, slug: `icp-it-${randomBytes(4).toString('hex')}`, planKey: 'trial' },
      });
    workspaceId = (await make('ICP Tenant')).id;
    otherWorkspaceId = (await make('Other Tenant')).id;
    const profile = await prisma.businessProfile.create({
      data: {
        workspaceId,
        name: 'Northwind Analytics',
        websiteUrl: 'https://northwind-analytics.example/',
        domain: `northwind-${randomBytes(2).toString('hex')}.example`,
        status: 'READY',
        summary: 'Demand forecasting software for multi-store retailers.',
        industriesServed: ['Grocery', 'Fashion retail'],
        targetMarkets: ['Merchandise planners', 'Supply chain leaders'],
      },
    });
    profileId = profile.id;
    await prisma.offering.create({
      data: { workspaceId, businessProfileId: profileId, type: 'PRODUCT', name: 'Forecast Studio' },
    });
  });

  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: { in: [workspaceId, otherWorkspaceId] } } });
    await app.get(QueueRegistry).get(QUEUE_NAMES.ai).drain(true);
    await app.close();
  });

  async function generation(hints: { countries?: string[] } = {}) {
    const g = await prisma.icpGeneration.create({
      data: { workspaceId, businessProfileId: profileId, trigger: 'MANUAL', hints },
    });
    const agentRunId = await app.get(AgentRunRecorder).create(prisma, {
      workspaceId,
      agentType: 'ICP_STRATEGIST',
      entity: { type: 'icp_generation', id: g.id },
      createdByUserId: null,
    });
    await prisma.icpGeneration.update({ where: { id: g.id }, data: { agentRunId } });
    return {
      id: g.id,
      agentRunId,
      ref: { workspaceId, generationId: g.id, actorUserId: null, requestId: 'it' },
    };
  }

  it('runs icp.generate through the ai queue and creates DRAFT ICPs with personas', async () => {
    const g = await generation({ countries: ['GB'] });
    await app.get(IcpJobs).enqueue(g.ref);
    let row = await prisma.icpGeneration.findUniqueOrThrow({ where: { id: g.id } });
    for (let i = 0; i < 160 && (row.status === 'QUEUED' || row.status === 'RUNNING'); i++) {
      await sleep(250);
      row = await prisma.icpGeneration.findUniqueOrThrow({ where: { id: g.id } });
    }
    expect(row).toMatchObject({ status: 'COMPLETED', errorCode: null });
    expect(row.icpIds.length).toBeGreaterThanOrEqual(1);

    const icps = await prisma.icp.findMany({
      where: { id: { in: row.icpIds } },
      include: { targetSegments: true },
    });
    for (const icp of icps) {
      expect(icp).toMatchObject({
        status: 'DRAFT',
        origin: 'AI',
        version: 1,
        businessProfileId: profileId,
      });
      expect(icp.lineageId).toBe(icp.id);
      expect((icp.firmographics as { countries: string[] }).countries).toEqual(['GB']);
      expect((icp.firmographics as { industries: string[] }).industries.length).toBeGreaterThan(0);
      expect(icp.targetSegments.length).toBeGreaterThan(0);
      expect(icp.rationale?.length ?? 0).toBeGreaterThan(80);
    }
    // The agent run is closed just after the generation: wait for it.
    let agent = await prisma.agentRun.findUniqueOrThrow({ where: { id: g.agentRunId } });
    for (let i = 0; i < 40 && agent.status === 'RUNNING'; i++) {
      await sleep(250);
      agent = await prisma.agentRun.findUniqueOrThrow({ where: { id: g.agentRunId } });
    }
    expect(agent.status).toBe('SUCCEEDED');
    expect((agent.steps as Array<{ status: string }>).every((s) => s.status === 'SUCCEEDED')).toBe(
      true,
    );
    const ai = await prisma.aiRun.findFirstOrThrow({ where: { agentRunId: g.agentRunId } });
    expect(ai).toMatchObject({ taskKey: 'icp.generate', status: 'SUCCESS', workspaceId });
    const checks = ai.checkResults as Array<{ id: string; outcome: string }>;
    expect(checks.find((c) => c.id === 'AIC-OUT-03')?.outcome).toBe('PASS');
    expect(checks.some((c) => c.id === 'AIC-OUT-16')).toBe(true);

    // Redelivery is a no-op; other tenants see nothing.
    await expect(app.get(IcpGenerationRunner).run(g.ref, { finalAttempt: true })).resolves.toBe(
      'skipped',
    );
    expect(await createTenantClient(prisma, otherWorkspaceId).icpGeneration.count()).toBe(0);
  });

  it('fails cleanly when the profile disappears, and the reconciler times out stuck runs', async () => {
    const queue = app.get(QueueRegistry).get(QUEUE_NAMES.ai);
    await queue.pause();
    try {
      const stuck = await generation();
      await prisma.$executeRaw`UPDATE icp_generations SET status = 'RUNNING', updated_at = now() - interval '31 minutes' WHERE id = ${stuck.id}::uuid`;
      const lost = await generation();
      await prisma.$executeRaw`UPDATE icp_generations SET updated_at = now() - interval '3 minutes' WHERE id = ${lost.id}::uuid`;
      const result = await app.get(IcpGenerationStuckReconciler).run();
      expect(result.acted).toBeGreaterThanOrEqual(2);
      expect(
        await prisma.icpGeneration.findUniqueOrThrow({ where: { id: stuck.id } }),
      ).toMatchObject({ status: 'FAILED', errorCode: 'TIMEOUT' });
      expect(await queue.getJob(`icp_${lost.id}`)).toBeDefined();
      await app.get(IcpGenerationRunner).fail(lost.ref, 'GENERATION_FAILED', 'generate');

      const orphan = await generation();
      await prisma.businessProfile.update({
        where: { id: profileId },
        data: { deletedAt: new Date() },
      });
      expect(await app.get(IcpGenerationRunner).run(orphan.ref, { finalAttempt: true })).toBe(
        'failed',
      );
      expect(
        await prisma.icpGeneration.findUniqueOrThrow({ where: { id: orphan.id } }),
      ).toMatchObject({ status: 'FAILED', errorCode: 'PROFILE_UNAVAILABLE' });
      await prisma.businessProfile.update({ where: { id: profileId }, data: { deletedAt: null } });
    } finally {
      await queue.drain(true);
      await queue.resume();
    }
  });
});
