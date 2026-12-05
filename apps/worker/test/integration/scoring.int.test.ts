import { randomBytes } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { QUEUE_NAMES } from '@lga/contracts';
import {
  loadWorkerEnv,
  PrismaService,
  QueueRegistry,
  ScoringJobs,
  SharedCircuitBreaker,
  syncCatalogs,
  VerificationJobs,
} from '@lga/core';
import { sleep } from '@lga/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';

const DAY = 86_400_000;

/**
 * Lead scoring through the `scoring` queue on real PostgreSQL and Valkey (PRD SCO-01, SCO-02,
 * ADR-0052): a new lead is scored with history, and a verification result (fake MillionVerifier)
 * enqueues a rescore that records the better data quality as a second history row.
 */
describe('Scoring worker', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  let workspaceId: string;
  let ownerId: string;
  let leadId: string;
  let contactId: string;
  const ref = () => ({ workspaceId, actorUserId: ownerId, requestId: 'worker-it' });
  const queues = [QUEUE_NAMES.scoring, QUEUE_NAMES.verification, QUEUE_NAMES.enrichment];

  async function until<T>(read: () => Promise<T>, done: (v: T) => boolean): Promise<T> {
    let value = await read();
    for (let i = 0; i < 150 && !done(value); i++) {
      await sleep(200);
      value = await read();
    }
    return value;
  }

  beforeAll(async () => {
    const env = loadWorkerEnv({
      ...process.env,
      APP_ENV: 'test',
      LOG_LEVEL: 'warn',
      INTEGRATIONS_MODE: 'fake',
      HEARTBEAT_INTERVAL_MS: '60000',
    });
    app = await Test.createTestingModule({
      imports: [WorkerModule.forRoot(env, { healthServer: false })],
    }).compile();
    await app.init();
    prisma = app.get(PrismaService);
    await syncCatalogs(prisma);
    await app.get(SharedCircuitBreaker).reset('millionverifier');
    for (const queue of queues) await app.get(QueueRegistry).get(queue).drain(true);
    const suffix = randomBytes(4).toString('hex');
    ownerId = (
      await prisma.user.create({
        data: {
          email: `score-${suffix}@fixture.test`,
          emailNormalized: `score-${suffix}@fixture.test`,
        },
      })
    ).id;
    workspaceId = (
      await prisma.workspace.create({
        data: {
          name: 'Scoring Tenant',
          slug: `score-it-${suffix}`,
          planKey: 'trial',
          // Research is covered by the core suite; keep this test free of AI calls.
          settings: { autoResearch: false },
          members: { create: { userId: ownerId, roleKey: 'OWNER' } },
        },
      })
    ).id;
    await prisma.creditGrant.create({
      data: {
        workspaceId,
        source: 'PLAN',
        grantedMillicredits: 20_000n,
        remainingMillicredits: 20_000n,
        expiresAt: new Date(Date.now() + 30 * DAY),
      },
    });
    const profile = await prisma.businessProfile.create({
      data: {
        workspaceId,
        name: 'Profile',
        websiteUrl: `https://${suffix}.test`,
        domain: `${suffix}.test`,
      },
    });
    const icp = await prisma.icp.create({
      data: {
        workspaceId,
        businessProfileId: profile.id,
        name: 'Software',
        status: 'ACTIVE',
        firmographics: { industries: ['Software'], countries: ['US'] },
      },
    });
    await prisma.targetSegment.create({
      data: { workspaceId, icpId: icp.id, name: 'Ops', titleKeywords: ['Head of Ops'] },
    });
    const company = await prisma.company.create({
      data: {
        workspaceId,
        name: 'Acme',
        domain: `acme-${suffix}.test`,
        industry: 'Software',
        hqCountry: 'US',
      },
    });
    const email = `valid.ops@acme-${suffix}.test`;
    contactId = (
      await prisma.contact.create({
        data: {
          workspaceId,
          companyId: company.id,
          fullName: 'Ops Person',
          title: 'Head of Ops',
          email,
          emailNormalized: email,
          lawfulBasis: 'LEGITIMATE_INTEREST',
          source: 'MANUAL',
        },
      })
    ).id;
    // A new lead is pending by default (score_requested_at DEFAULT now()).
    leadId = (await prisma.lead.create({ data: { workspaceId, contactId, icpId: icp.id } })).id;
  });

  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({ where: { id: ownerId } });
    for (const queue of queues) await app.get(QueueRegistry).get(queue).drain(true);
    await app.close();
  });

  const lead = () => prisma.lead.findUniqueOrThrow({ where: { id: leadId } });
  const history = () =>
    prisma.leadScore.findMany({ where: { leadId }, orderBy: { computedAt: 'asc' } });

  it('scores a new lead through the queue', async () => {
    expect(await app.get(ScoringJobs).enqueue(ref())).toBe(true);
    const row = await until(lead, (l) => l.scoreRequestedAt === null && l.score !== null);
    expect(row.score).not.toBeNull();
    expect(row.tier).not.toBeNull();
    expect(await history()).toHaveLength(1);
  });

  it('rescores after a verification result raises the data quality', async () => {
    const before = await lead();
    await prisma.contact.update({
      where: { id: contactId },
      data: { verificationRequestedAt: new Date() },
    });
    expect(await app.get(VerificationJobs).enqueue(ref())).toBe(true);
    const rows = await until(history, (h) => h.length >= 2);
    expect(rows).toHaveLength(2);
    const after = await lead();
    expect(after.score!).toBeGreaterThan(before.score!);
    const breakdown = rows[1]!.breakdown as { reasons: Array<{ text: string }> };
    expect(breakdown.reasons.map((r) => r.text)).toContain('Email verified');
  });
});
