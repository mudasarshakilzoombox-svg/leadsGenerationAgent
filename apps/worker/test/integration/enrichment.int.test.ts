import { randomBytes } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { QUEUE_NAMES } from '@lga/contracts';
import {
  CredentialVault,
  EnrichmentJobs,
  EnrichmentRunner,
  loadWorkerEnv,
  PrismaService,
  QueueRegistry,
  SharedCircuitBreaker,
  SuppressionWriter,
  syncCatalogs,
  uuidv7,
} from '@lga/core';
import { sleep } from '@lga/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';

const DAY = 86_400_000;

/**
 * Enrichment end to end on real PostgreSQL and Valkey (PRD ENR-01, ENR-02 AC1, ENR-03, ENR-04
 * basic, ADR-0050) with the fake Hunter, the fake MillionVerifier, the fake AI provider and the
 * built-in fixture sites: a found email is stored with provenance and then verified
 * automatically; company details fill only empty fields; homepage facts are stored with their
 * source URL and charged once, and not again within 90 days.
 */
describe('Enrichment worker', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  let workspaceId: string;
  let ownerId: string;
  let runner: EnrichmentRunner;
  const ref = () => ({ workspaceId, actorUserId: ownerId, requestId: 'worker-it' });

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
    runner = app.get(EnrichmentRunner);
    await syncCatalogs(prisma);
    for (const provider of ['hunter', 'millionverifier'])
      await app.get(SharedCircuitBreaker).reset(provider);
    for (const queue of [QUEUE_NAMES.enrichment, QUEUE_NAMES.verification])
      await app.get(QueueRegistry).get(queue).drain(true);
    const suffix = randomBytes(4).toString('hex');
    const owner = await prisma.user.create({
      data: {
        email: `enrich-${suffix}@fixture.test`,
        emailNormalized: `enrich-${suffix}@fixture.test`,
      },
    });
    ownerId = owner.id;
    workspaceId = (
      await prisma.workspace.create({
        data: {
          name: 'Enrichment Tenant',
          slug: `enrich-it-${suffix}`,
          planKey: 'trial',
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
  });

  beforeEach(() => {
    runner.now = () => new Date();
  });

  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({ where: { id: ownerId } });
    for (const queue of [QUEUE_NAMES.enrichment, QUEUE_NAMES.verification])
      await app.get(QueueRegistry).get(queue).drain(true);
    await app.close();
  });

  const company = (domain: string, data: Record<string, unknown> = {}) =>
    prisma.company.create({ data: { workspaceId, name: domain, domain, ...data } });

  it('finds an email through the queue, stores it with provenance, then verifies it automatically', async () => {
    const acme = await company('acme-find.test');
    const maya = await prisma.contact.create({
      data: {
        workspaceId,
        companyId: acme.id,
        firstName: 'Maya',
        lastName: 'Chen',
        fullName: 'Maya Chen',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'MANUAL',
        emailSearchRequestedAt: new Date(),
      },
    });
    expect(await app.get(EnrichmentJobs).enqueue('find-email', ref())).toBe(true);

    let row = await prisma.contact.findUniqueOrThrow({ where: { id: maya.id } });
    for (let i = 0; i < 100 && (row.emailStatus === 'UNVERIFIED' || !row.email); i++) {
      await sleep(200);
      row = await prisma.contact.findUniqueOrThrow({ where: { id: maya.id } });
    }
    expect(row).toMatchObject({
      email: 'maya.chen@acme-find.test',
      emailConfidence: 91,
      emailSearchRequestedAt: null,
      verificationRequestedAt: null,
    });
    expect(row.emailStatus).not.toBe('UNVERIFIED');
    expect(row.emailVerifiedAt).not.toBeNull();
    const provenance = await prisma.fieldProvenance.findFirstOrThrow({
      where: { contactId: maya.id, field: 'email' },
      include: { dataSource: true },
    });
    expect(provenance.dataSource).toMatchObject({ type: 'ENRICHMENT', provider: 'hunter' });
    expect(
      await prisma.emailVerification.count({ where: { workspaceId, contactId: maya.id } }),
    ).toBe(1);
  });

  it('marks a person the finder cannot find as NOT_FOUND', async () => {
    const acme = await company('acme-missing.test');
    const nobody = await prisma.contact.create({
      data: {
        workspaceId,
        companyId: acme.id,
        firstName: 'Pat',
        lastName: 'Nobody',
        fullName: 'Pat Nobody',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'MANUAL',
        emailSearchRequestedAt: new Date(),
      },
    });
    expect(await runner.findEmails(ref())).toMatchObject({ done: 1, stopped: null });
    expect(await prisma.contact.findUniqueOrThrow({ where: { id: nobody.id } })).toMatchObject({
      email: null,
      emailStatus: 'NOT_FOUND',
      emailSearchRequestedAt: null,
    });
  });

  it('fills only empty company fields, with provenance per filled field', async () => {
    const c = await company('acme-firmo.test', {
      industry: 'Retail',
      enrichmentRequestedAt: new Date(),
    });
    expect(await runner.enrichCompanies(ref())).toMatchObject({ done: 1, more: false });
    const row = await prisma.company.findUniqueOrThrow({ where: { id: c.id } });
    expect(row).toMatchObject({
      industry: 'Retail',
      employeeRange: '51-200',
      hqCountry: 'US',
      hqCity: 'Austin',
      enrichmentRequestedAt: null,
    });
    expect(row.enrichedAt).not.toBeNull();
    const fields = (
      await prisma.fieldProvenance.findMany({ where: { companyId: c.id }, select: { field: true } })
    ).map((f) => f.field);
    expect(fields).toContain('employeeRange');
    expect(fields).not.toContain('industry');
  });

  it('never calls the provider for a suppressed domain or an excluded company (Gate 2 F3)', async () => {
    const blocked = await company('blocked-enrich.test', { enrichmentRequestedAt: new Date() });
    const excluded = await company('excluded-enrich.test', { status: 'EXCLUDED' });
    await app
      .get(SuppressionWriter)
      .add(workspaceId, [{ kind: 'DOMAIN', domain: 'blocked-enrich.test' }], {
        reason: 'MANUAL',
        sourceType: 'manual',
      });
    const person = (companyId: string, firstName: string) =>
      prisma.contact.create({
        data: {
          workspaceId,
          companyId,
          firstName,
          lastName: 'Chen',
          fullName: `${firstName} Chen`,
          lawfulBasis: 'LEGITIMATE_INTEREST',
          source: 'MANUAL',
          emailSearchRequestedAt: new Date(),
        },
      });
    const [a, b] = [await person(blocked.id, 'Maya'), await person(excluded.id, 'Maya')];
    const calls = () => prisma.providerCall.count({ where: { workspaceId } });
    const before = await calls();

    await runner.findEmails(ref());
    await runner.enrichCompanies(ref());

    expect(await calls()).toBe(before);
    for (const id of [a.id, b.id])
      expect(await prisma.contact.findUniqueOrThrow({ where: { id } })).toMatchObject({
        email: null,
        emailStatus: 'UNVERIFIED',
        emailSearchRequestedAt: null,
      });
    expect(await prisma.company.findUniqueOrThrow({ where: { id: blocked.id } })).toMatchObject({
      enrichmentRequestedAt: null,
      enrichedAt: null,
    });
  });

  it('stores at most 3 sourced homepage facts, charges 2 credits once, and serves the cache for free', async () => {
    const c = await company('northwind-analytics.example', { researchRequestedAt: new Date() });
    expect(await runner.research(ref(), { finalAttempt: false })).toMatchObject({
      done: 1,
      stopped: null,
    });
    const facts = await prisma.researchFact.findMany({ where: { companyId: c.id } });
    expect(facts.length).toBeGreaterThan(0);
    expect(facts.length).toBeLessThanOrEqual(3);
    for (const f of facts) {
      expect(f.sourceUrl).toMatch(/^https:\/\/northwind-analytics\.example\/?$/);
      expect(f.aiRunId).not.toBeNull();
      expect(f.expiresAt.getTime() - f.retrievedAt.getTime()).toBe(90 * DAY);
    }
    expect(await prisma.company.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({
      researchOutcome: 'FOUND',
      researchRequestedAt: null,
    });
    const charges = () =>
      prisma.usageLedger.findMany({
        where: { workspaceId, action: 'RESEARCH', referenceId: c.id },
      });
    expect((await charges()).map((r) => [r.status, r.quantity])).toEqual([['SETTLED', 2_000n]]);

    // Requested again within 90 days (even next month, another credit key): the cache answers.
    runner.now = () => new Date(Date.now() + 40 * DAY);
    await prisma.company.update({ where: { id: c.id }, data: { researchRequestedAt: new Date() } });
    expect(await runner.research(ref(), { finalAttempt: false })).toMatchObject({ done: 0 });
    expect(await charges()).toHaveLength(1);
    expect(await prisma.researchFact.count({ where: { companyId: c.id } })).toBe(facts.length);
  });

  it('a site that cannot be read releases the credits and records why', async () => {
    const c = await company('shell-app.example', { researchRequestedAt: new Date() });
    await runner.research(ref(), { finalAttempt: false });
    expect(await prisma.company.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({
      researchOutcome: 'UNREACHABLE',
      researchRequestedAt: null,
    });
    expect(await prisma.researchFact.count({ where: { companyId: c.id } })).toBe(0);
    const rows = await prisma.usageLedger.findMany({
      where: { workspaceId, action: 'RESEARCH', referenceId: c.id },
    });
    expect(rows.map((r) => r.status)).toEqual(['RELEASED']);
  });
  it('uses the default data provider: Apollo finds emails and enriches companies (ADR-0056)', async () => {
    const apolloId = uuidv7();
    const sealed = app.get(CredentialVault).seal(workspaceId, apolloId, 'fake_ok_apollo_worker');
    await prisma.providerConnection.create({
      data: {
        id: apolloId,
        workspaceId,
        provider: 'apollo',
        category: 'DATA',
        credentialsEncrypted: sealed.bytes,
        keyVersion: sealed.keyVersion,
        secretHint: sealed.hint,
        isDefault: true,
      },
    });
    const acme = await company('acme-apollo.test');
    const maya = await prisma.contact.create({
      data: {
        workspaceId,
        companyId: acme.id,
        firstName: 'Maya',
        lastName: 'Chen',
        fullName: 'Maya Chen',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'MANUAL',
        emailSearchRequestedAt: new Date(),
      },
    });
    const firmo = await company('acme-apollo-firmo.test', { enrichmentRequestedAt: new Date() });

    expect(await runner.findEmails(ref())).toMatchObject({ done: 1, stopped: null });
    expect(await runner.enrichCompanies(ref())).toMatchObject({ done: 1, stopped: null });

    // The found address is verified automatically; wait so its credit is settled here.
    let found = await prisma.contact.findUniqueOrThrow({ where: { id: maya.id } });
    for (let i = 0; i < 100 && found.emailStatus === 'UNVERIFIED'; i++) {
      await sleep(200);
      found = await prisma.contact.findUniqueOrThrow({ where: { id: maya.id } });
    }
    expect(found).toMatchObject({ email: 'maya.chen@acme-apollo.test', emailConfidence: 95 });
    expect(found.emailStatus).not.toBe('UNVERIFIED');
    expect(await prisma.company.findUniqueOrThrow({ where: { id: firmo.id } })).toMatchObject({
      industry: 'Software',
      employeeRange: '51-200',
      hqCountry: 'US',
    });
    const provenance = await prisma.fieldProvenance.findFirstOrThrow({
      where: { contactId: maya.id, field: 'email' },
      include: { dataSource: true },
    });
    expect(provenance.dataSource).toMatchObject({
      type: 'ENRICHMENT',
      provider: 'apollo',
      providerConnectionId: apolloId,
    });
    // The workspace's own key: finding and enriching charge nothing (verification is separate).
    expect(
      await prisma.usageLedger.count({
        where: {
          workspaceId,
          action: { in: ['EMAIL_FINDER', 'COMPANY_ENRICHMENT'] },
          referenceId: { in: [maya.id, firmo.id] },
        },
      }),
    ).toBe(0);
    expect(await prisma.providerCall.count({ where: { workspaceId, provider: 'apollo' } })).toBe(2);
    await prisma.providerConnection.update({
      where: { id: apolloId },
      data: { revokedAt: new Date(), credentialsEncrypted: null, isDefault: false },
    });
  });

  it('without a workspace key, uses ours: 1 credit per email found or company filled (ADR-0055)', async () => {
    await prisma.providerConnection.updateMany({
      where: { workspaceId, provider: 'hunter' },
      data: { revokedAt: new Date(), credentialsEncrypted: null },
    });
    const acme = await company('acme-platform.test');
    const person = (first: string, last: string) =>
      prisma.contact.create({
        data: {
          workspaceId,
          companyId: acme.id,
          firstName: first,
          lastName: last,
          fullName: `${first} ${last}`,
          lawfulBasis: 'LEGITIMATE_INTEREST',
          source: 'MANUAL',
          emailSearchRequestedAt: new Date(),
        },
      });
    const found = await person('Maya', 'Chen');
    const missing = await person('Pat', 'Nobody');
    const firmo = await company('acme-platform-firmo.test', { enrichmentRequestedAt: new Date() });
    const callsBefore = await prisma.providerCall.count({
      where: { workspaceId, provider: 'hunter' },
    });

    expect(await runner.findEmails(ref())).toMatchObject({ done: 2, stopped: null });
    expect(await runner.enrichCompanies(ref())).toMatchObject({ done: 1, stopped: null });

    expect((await prisma.contact.findUniqueOrThrow({ where: { id: found.id } })).email).toBe(
      'maya.chen@acme-platform.test',
    );
    const ledger = (action: string, id: string) =>
      prisma.usageLedger.findMany({
        where: { workspaceId, action, referenceId: id },
        select: { status: true, quantity: true },
      });
    expect(await ledger('EMAIL_FINDER', found.id)).toEqual([
      { status: 'SETTLED', quantity: 1_000n },
    ]);
    expect((await ledger('EMAIL_FINDER', missing.id)).map((r) => r.status)).toEqual(['RELEASED']);
    expect(await ledger('COMPANY_ENRICHMENT', firmo.id)).toEqual([
      { status: 'SETTLED', quantity: 1_000n },
    ]);
    // Our key: no workspace connection on the metered calls.
    const calls = await prisma.providerCall.findMany({
      where: { workspaceId, provider: 'hunter' },
      orderBy: { createdAt: 'asc' },
      skip: callsBefore,
      select: { providerConnectionId: true, operation: true },
    });
    expect(calls.map((c) => c.operation).sort()).toEqual([
      'company.enrich',
      'email.find',
      'email.find',
    ]);
    expect(calls.every((c) => c.providerConnectionId === null)).toBe(true);
  });

  it('without a workspace key and no credits, stops and clears the requests', async () => {
    await prisma.creditGrant.updateMany({
      where: { workspaceId },
      data: { remainingMillicredits: 0n },
    });
    const acme = await company('acme-broke.test');
    const c = await prisma.contact.create({
      data: {
        workspaceId,
        companyId: acme.id,
        firstName: 'Lee',
        lastName: 'Broke',
        fullName: 'Lee Broke',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'MANUAL',
        emailSearchRequestedAt: new Date(),
      },
    });
    expect(await runner.findEmails(ref())).toMatchObject({ stopped: 'NO_CREDITS' });
    expect(await prisma.contact.findUniqueOrThrow({ where: { id: c.id } })).toMatchObject({
      email: null,
      emailSearchRequestedAt: null,
    });
  });
});
