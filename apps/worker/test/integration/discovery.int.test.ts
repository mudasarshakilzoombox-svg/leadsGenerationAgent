import { randomBytes } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { QUEUE_NAMES } from '@lga/contracts';
import {
  CredentialVault,
  DiscoveryJobs,
  loadWorkerEnv,
  PrismaService,
  QueueRegistry,
  SharedCircuitBreaker,
  syncCatalogs,
  uuidv7,
} from '@lga/core';
import { sleep } from '@lga/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';

/**
 * Discovery end to end on real PostgreSQL and Valkey (PRD DISC-03, ADR-0047): a queued run is
 * picked up by the `discovery` queue worker, searches the fake Hunter and imports companies,
 * contacts and leads with provenance.
 */
describe('Discovery worker', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  let workspaceId: string;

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
    await app.get(SharedCircuitBreaker).reset('hunter');
    await app.get(QueueRegistry).get(QUEUE_NAMES.discovery).drain(true);
    workspaceId = (
      await prisma.workspace.create({
        data: {
          name: 'Discovery Tenant',
          slug: `disc-it-${randomBytes(4).toString('hex')}`,
          planKey: 'trial',
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await app.get(QueueRegistry).get(QUEUE_NAMES.discovery).drain(true);
    await app.close();
  });

  it('runs a queued discovery to completion through the queue', async () => {
    const profile = await prisma.businessProfile.create({
      data: { workspaceId, name: 'Disco', websiteUrl: 'https://disco.test/', domain: 'disco.test' },
    });
    const icp = await prisma.icp.create({
      data: { workspaceId, businessProfileId: profile.id, name: 'Disco ICP', status: 'ACTIVE' },
    });
    const connectionId = uuidv7();
    const sealed = app.get(CredentialVault).seal(workspaceId, connectionId, 'fake_ok_worker');
    await prisma.providerConnection.create({
      data: {
        id: connectionId,
        workspaceId,
        provider: 'hunter',
        category: 'DATA',
        credentialsEncrypted: sealed.bytes,
        keyVersion: sealed.keyVersion,
        secretHint: sealed.hint,
      },
    });
    const run = await prisma.discoveryRun.create({
      data: {
        workspaceId,
        businessProfileId: profile.id,
        icpId: icp.id,
        provider: 'hunter',
        providerConnectionId: connectionId,
        status: 'QUEUED',
        queryPlan: {
          company: {
            industries: ['Software'],
            countries: [],
            employeeRanges: [],
            revenueRanges: [],
            technologies: [],
            keywords: [],
            excludeIndustries: [],
            excludeCountries: [],
            excludeDomains: [],
          },
          people: { seniorities: [], departments: [], titleKeywords: [] },
          maxCompanies: 3,
          contactsPerCompany: 2,
        },
      },
    });
    expect(
      await app.get(DiscoveryJobs).enqueue({
        workspaceId,
        runId: run.id,
        actorUserId: null,
        requestId: 'worker-it',
      }),
    ).toBe(true);

    let status = 'QUEUED';
    for (let i = 0; i < 100 && status !== 'COMPLETED' && status !== 'FAILED'; i++) {
      await sleep(200);
      status = (await prisma.discoveryRun.findUniqueOrThrow({ where: { id: run.id } })).status;
    }
    const done = await prisma.discoveryRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(done).toMatchObject({ status: 'COMPLETED', companiesTotal: 3, companiesProcessed: 3 });
    // fernhill-software.test, larkspur-health.test, northwind.test: 2 people each.
    expect(done.resultsNew).toBe(6);
    expect(await prisma.lead.count({ where: { workspaceId, discoveryRunId: run.id } })).toBe(6);
    expect(await prisma.fieldProvenance.count({ where: { workspaceId } })).toBeGreaterThan(6 * 4);
  });
});
