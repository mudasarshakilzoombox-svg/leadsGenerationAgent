// Discovery runner (P2.3, PRD DISC-03, ADR-0047) against real PostgreSQL and Valkey with the fake
// Hunter (recorded-shape fixtures through the real ProviderCaller): admission order (exclusions
// and suppressed domains skipped before the paid call), suppression of addresses, dedupe by email
// and by name + company, leads per ICP, 100% field provenance, cancel with partial results,
// quota failure, the stored-contact limit, rate-limit deferral, resume and the stuck reconciler.
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { SearchPlan } from '@lga/contracts';
import type { Redis } from 'ioredis';
import type { PinoLogger } from 'nestjs-pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BaseServerEnv } from '../../src/config/env.js';
import { uuidv7 } from '../../src/database/uuidv7.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { AuditService } from '../../src/modules/audit/index.js';
import { CreditsService, EntitlementService } from '../../src/modules/billing/index.js';
import { SuppressionChecker, suppressionEmailHash } from '../../src/modules/compliance/index.js';
import { createApolloFake } from '../../src/modules/integrations/infrastructure/providers/apollo/apollo.fake.js';
import { createHunterFake } from '../../src/modules/integrations/infrastructure/providers/hunter/hunter.fake.js';
import {
  CredentialVault,
  ProviderCallRecorder,
  ProviderCaller,
  SharedCircuitBreaker,
} from '../../src/modules/integrations/index.js';
import {
  DataSourceRecorder,
  DiscoveryDeferred,
  DiscoveryRunner,
  DiscoveryRunStuckReconciler,
  type DiscoveryJobs,
} from '../../src/modules/prospecting/index.js';
import { RateLimiter } from '../../src/platform/rate-limit/rate-limiter.js';
import { createRedis } from '../../src/redis/redis.js';
import { FieldCrypto } from '../../src/security/field-crypto.js';
import {
  asPrismaService,
  createTenantFixture,
  createTestPrisma,
  destroyTenantFixture,
  type TenantFixture,
} from './fixtures.js';

const PEPPER = 'discovery-int-test-email-pepper-0123456789';
const env = { APP_ENV: 'test', EMAIL_HASH_PEPPER: PEPPER } as BaseServerEnv;
const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setContext: vi.fn(),
} as unknown as PinoLogger;
const vault = new CredentialVault(new FieldCrypto(new Map([[1, Buffer.alloc(32, 7)]]), 1));

let prisma: PrismaClient;
let redis: Redis;
let W: TenantFixture;
let fake: ReturnType<typeof createHunterFake>;
let apolloFake: ReturnType<typeof createApolloFake>;
let caller: ProviderCaller;
let runner: DiscoveryRunner;
let credits: CreditsService;
let personaId: string;
const DAY = 86_400_000;

async function grant(amount: number): Promise<void> {
  const milli = BigInt(amount * 1000);
  await prisma.creditGrant.create({
    data: {
      workspaceId: W.workspaceId,
      source: 'PLAN',
      grantedMillicredits: milli,
      remainingMillicredits: milli,
      expiresAt: new Date(Date.now() + 365 * DAY),
    },
  });
}

/** Settled discovery charges of this workspace, in credits. */
async function charged(): Promise<number> {
  const rows = await prisma.usageLedger.findMany({
    where: { workspaceId: W.workspaceId, action: 'DISCOVERY_CONTACT', status: 'SETTLED' },
    select: { quantity: true },
  });
  return rows.reduce((sum, r) => sum + Number(r.quantity), 0) / 1000;
}

/** A run on our own Hunter key (ADR-0055): no workspace connection. */
async function createPlatformRun(patch: Partial<SearchPlan> = {}, icpId = W.ids.icp) {
  const run = await prisma.discoveryRun.create({
    data: {
      workspaceId: W.workspaceId,
      businessProfileId: W.ids.businessProfile,
      icpId,
      personaIds: [],
      provider: 'hunter',
      providerConnectionId: null,
      credentialSource: 'PLATFORM',
      status: 'QUEUED',
      queryPlan: plan(patch),
      createdByUserId: W.ownerId,
    },
  });
  return run.id;
}

const plan = (patch: Partial<SearchPlan> = {}): SearchPlan => ({
  company: {
    industries: ['Software'],
    countries: ['US'],
    employeeRanges: [],
    revenueRanges: [],
    technologies: [],
    keywords: [],
    excludeIndustries: [],
    excludeCountries: [],
    excludeDomains: ['juniper-legal.test'],
  },
  people: { seniorities: ['VP', 'DIRECTOR'], departments: ['Sales'], titleKeywords: [] },
  maxCompanies: 12,
  contactsPerCompany: 5,
  ...patch,
});

async function connection(secret: string): Promise<string> {
  await prisma.providerConnection.updateMany({
    where: { workspaceId: W.workspaceId, provider: 'hunter', revokedAt: null },
    data: { revokedAt: new Date(), credentialsEncrypted: null },
  });
  const id = uuidv7();
  const sealed = vault.seal(W.workspaceId, id, secret);
  await prisma.providerConnection.create({
    data: {
      id,
      workspaceId: W.workspaceId,
      provider: 'hunter',
      category: 'DATA',
      credentialsEncrypted: sealed.bytes,
      keyVersion: sealed.keyVersion,
      secretHint: sealed.hint,
    },
  });
  return id;
}

async function createRun(
  connectionId: string,
  patch: Partial<SearchPlan> = {},
  icpId = W.ids.icp,
): Promise<string> {
  const run = await prisma.discoveryRun.create({
    data: {
      workspaceId: W.workspaceId,
      businessProfileId: W.ids.businessProfile,
      icpId,
      personaIds: [],
      provider: 'hunter',
      providerConnectionId: connectionId,
      status: 'QUEUED',
      queryPlan: plan(patch),
      createdByUserId: W.ownerId,
    },
  });
  return run.id;
}

const ref = (runId: string) => ({
  workspaceId: W.workspaceId,
  runId,
  actorUserId: W.ownerId,
  requestId: 'test',
});

const runRow = (id: string) => prisma.discoveryRun.findUniqueOrThrow({ where: { id } });
const domainSearches = () => fake.calls.filter((c) => c.path === '/v2/domain-search').length;

beforeAll(async () => {
  prisma = createTestPrisma();
  const url = process.env.VALKEY_URL;
  if (!url) throw new Error('VALKEY_URL is required for integration tests');
  redis = createRedis(url, 'commands');
  await redis.select(6);
});

beforeEach(async () => {
  await redis.flushdb();
  W = await createTenantFixture(prisma, 'discovery');
  fake = createHunterFake();
  apolloFake = createApolloFake();
  const service = asPrismaService(prisma);
  caller = new ProviderCaller(
    service,
    vault,
    new SharedCircuitBreaker(redis, env, logger),
    new RateLimiter(redis, env),
    new ProviderCallRecorder(service),
    { for: (provider) => (provider === 'apollo' ? apolloFake : fake) },
    new DataSourceRecorder(service),
    logger,
  );
  caller.sleep = vi.fn(() => Promise.resolve());
  credits = new CreditsService(service, new AuditService(service), logger);
  runner = new DiscoveryRunner(
    service,
    caller,
    new SuppressionChecker(service, env),
    new EntitlementService(service, redis, env, logger, new AuditService(service)),
    credits,
    new EventEmitter2(),
    logger,
  );
  const persona = await prisma.targetSegment.create({
    data: {
      workspaceId: W.workspaceId,
      icpId: W.ids.icp,
      name: 'Sales leaders',
      titleKeywords: ['VP of Sales'],
      seniorities: ['VP'],
      departments: ['Sales'],
    },
  });
  personaId = persona.id;
});

afterEach(async () => {
  vi.clearAllMocks();
  await destroyTenantFixture(prisma, W);
});

afterAll(async () => {
  await redis.flushdb();
  redis.disconnect();
  await prisma.$disconnect();
});

describe('DiscoveryRunner', () => {
  it('admits new people with provenance, skipping exclusions and suppressions before paying', async () => {
    // Existing data: Maya (same email) and Daniel (same name, other email) at northwind.test.
    const northwind = await prisma.company.create({
      data: { workspaceId: W.workspaceId, name: 'Northwind', domain: 'northwind.test' },
    });
    for (const [first, last, email] of [
      ['Maya', 'Chen', 'maya.chen@northwind.test'],
      ['Daniel', 'Okafor', 'd.okafor@northwind.test'],
    ] as const) {
      await prisma.contact.create({
        data: {
          workspaceId: W.workspaceId,
          companyId: northwind.id,
          firstName: first,
          lastName: last,
          fullName: `${first} ${last}`,
          email,
          emailNormalized: email,
          lawfulBasis: 'CUSTOMER_PROVIDED',
          source: 'IMPORT',
        },
      });
    }
    // A suppressed domain and a suppressed address.
    await prisma.suppression.createMany({
      data: [
        { workspaceId: W.workspaceId, domain: 'competitor.example', reason: 'COMPETITOR' },
        {
          workspaceId: W.workspaceId,
          emailHash: suppressionEmailHash('Priya.Nair@fernhill-software.test', PEPPER),
          reason: 'UNSUBSCRIBED',
        },
      ],
    });
    const connectionId = await connection('fake_ok_discovery');
    const runId = await createRun(connectionId);

    await expect(runner.run(ref(runId))).resolves.toBe('completed');

    const run = await runRow(runId);
    expect(run).toMatchObject({
      status: 'COMPLETED',
      companiesTotal: 12,
      companiesProcessed: 12,
      resultsFound: 40, // 8 companies with 5 people each
      resultsNew: 37,
      resultsDuplicate: 2,
      resultsSuppressed: 2, // competitor.example (company) + Priya (address)
      resultsExcluded: 2, // gmail.com (webmail) + juniper-legal.test (ICP exclusion)
      errorCode: null,
    });
    expect(run.startedAt).not.toBeNull();
    expect(run.finishedAt).not.toBeNull();
    expect(run.dataSourceId).not.toBeNull();
    // DISC-03 AC3: no paid search for the suppressed, webmail and excluded domains.
    expect(domainSearches()).toBe(9);
    const metered = await prisma.providerCall.count({
      where: { entityId: runId, operation: 'people.domain_search' },
    });
    expect(metered).toBe(9);

    const discovered = await prisma.contact.findMany({
      where: { workspaceId: W.workspaceId, source: 'DISCOVERY' },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        fullName: true,
        title: true,
        seniority: true,
        lawfulBasis: true,
        emailStatus: true,
        companyId: true,
      },
    });
    expect(discovered).toHaveLength(37);
    const emails = discovered.map((c) => c.email);
    expect(emails).not.toContain('priya.nair@fernhill-software.test');
    expect(emails.some((e) => e?.startsWith('info@'))).toBe(false);
    expect(emails.some((e) => e?.endsWith('@competitor.example'))).toBe(false);
    expect(emails.some((e) => e?.endsWith('@juniper-legal.test'))).toBe(false);
    for (const c of discovered) {
      expect(c.lawfulBasis).toBe('LEGITIMATE_INTEREST');
      expect(c.emailStatus).toBe('UNVERIFIED');
      expect(c.companyId).not.toBeNull();
    }
    // No duplicate contacts at northwind.test (DISC-03 AC2).
    expect(await prisma.contact.count({ where: { companyId: northwind.id } })).toBe(5);

    // Leads: every new contact plus the two matched ones, tagged with the run.
    const leads = await prisma.lead.findMany({
      where: { workspaceId: W.workspaceId, discoveryRunId: runId },
      select: { segmentId: true, contact: { select: { title: true } } },
    });
    expect(leads).toHaveLength(39);
    expect(leads.find((l) => l.contact.title === 'VP of Sales')?.segmentId).toBe(personaId);

    // DISC-03 AC4 and Gate 2: provenance for 100% of the fields set on new contacts.
    const provenance = await prisma.fieldProvenance.findMany({
      where: { workspaceId: W.workspaceId, contactId: { in: discovered.map((c) => c.id) } },
      select: { contactId: true, field: true, dataSourceId: true },
    });
    for (const c of discovered) {
      const fields = new Set(provenance.filter((p) => p.contactId === c.id).map((p) => p.field));
      for (const field of [
        'email',
        'firstName',
        'lastName',
        'fullName',
        'title',
        'seniority',
      ] as const) {
        if (c[field] !== null && c[field] !== 'UNKNOWN')
          expect(fields, `${c.email} ${field}`).toContain(field);
      }
    }
    const sources = await prisma.dataSource.findMany({
      where: { id: { in: [...new Set(provenance.map((p) => p.dataSourceId))] } },
      select: { type: true, provider: true, lawfulBasis: true },
    });
    expect(sources.every((s) => s.type === 'PROVIDER_API' && s.provider === 'hunter')).toBe(true);
    expect(sources.every((s) => s.lawfulBasis === 'LEGITIMATE_INTEREST')).toBe(true);
    // New companies carry provenance too.
    const fernhill = await prisma.company.findFirstOrThrow({
      where: { workspaceId: W.workspaceId, domain: 'fernhill-software.test' },
    });
    const companyFields = await prisma.fieldProvenance.findMany({
      where: { companyId: fernhill.id },
      select: { field: true },
    });
    expect(companyFields.map((f) => f.field).sort()).toEqual(['domain', 'name', 'websiteUrl']);
  });

  it('never duplicates on a second run, and adds leads for another ICP', async () => {
    const connectionId = await connection('fake_ok_twice');
    const first = await createRun(connectionId);
    await runner.run(ref(first));
    const contacts = await prisma.contact.count({ where: { workspaceId: W.workspaceId } });

    const otherIcp = await prisma.icp.create({
      data: {
        workspaceId: W.workspaceId,
        businessProfileId: W.ids.businessProfile,
        name: 'Second ICP',
      },
    });
    const second = await createRun(connectionId, {}, otherIcp.id);
    await expect(runner.run(ref(second))).resolves.toBe('completed');
    const run = await runRow(second);
    expect(run.resultsNew).toBe(0);
    expect(run.resultsDuplicate).toBe(run.resultsFound - run.resultsSuppressed);
    expect(await prisma.contact.count({ where: { workspaceId: W.workspaceId } })).toBe(contacts);
    expect(
      await prisma.lead.count({ where: { workspaceId: W.workspaceId, icpId: otherIcp.id } }),
    ).toBe(run.resultsDuplicate);
  });

  it('stops after the current company when cancelled, keeping partial results', async () => {
    const connectionId = await connection('fake_ok_cancel');
    const runId = await createRun(connectionId);
    const original = caller.call.bind(caller);
    let searches = 0;
    vi.spyOn(caller, 'call').mockImplementation(async (ctx, op) => {
      const result = await original(ctx, op);
      if (op.name === 'people.domain_search' && ++searches === 2) {
        await prisma.discoveryRun.update({
          where: { id: runId },
          data: { cancelRequestedAt: new Date() },
        });
      }
      return result;
    });

    await expect(runner.run(ref(runId))).resolves.toBe('canceled');
    const run = await runRow(runId);
    expect(run.status).toBe('CANCELED');
    expect(run.companiesProcessed).toBe(2);
    expect(run.resultsNew).toBe(10);
    expect(
      await prisma.contact.count({ where: { workspaceId: W.workspaceId, source: 'DISCOVERY' } }),
    ).toBe(10);
  });

  it('fails on an exhausted provider plan and keeps what it found', async () => {
    const connectionId = await connection('fake_quota_run');
    const runId = await createRun(connectionId);
    await expect(runner.run(ref(runId))).resolves.toBe('failed');
    const run = await runRow(runId);
    expect(run.status).toBe('FAILED');
    expect(run.errorCode).toBe('QUOTA_EXHAUSTED');
    expect(run.errorMessage).toMatch(/out of searches/);
    expect(run.companiesProcessed).toBe(1);
    expect(run.resultsNew).toBe(5);
  });

  it('stops at the stored-contact limit', async () => {
    const used = await prisma.contact.count({
      where: { workspaceId: W.workspaceId, deletedAt: null },
    });
    await prisma.entitlement.create({
      data: {
        workspaceId: W.workspaceId,
        key: 'contactsStored',
        value: BigInt(used + 7),
        source: 'OVERRIDE',
      },
    });
    const connectionId = await connection('fake_ok_limit');
    const runId = await createRun(connectionId);
    await expect(runner.run(ref(runId))).resolves.toBe('completed');
    const run = await runRow(runId);
    expect(run.errorCode).toBe('CONTACT_LIMIT');
    expect(run.resultsNew).toBe(7);
    expect(run.companiesProcessed).toBeLessThan(12);
    expect(
      await prisma.contact.count({ where: { workspaceId: W.workspaceId, deletedAt: null } }),
    ).toBe(used + 7);
  });

  it('defers on a provider rate limit without failing the run', async () => {
    const connectionId = await connection('fake_ratelimited_run');
    const runId = await createRun(connectionId);
    await expect(runner.run(ref(runId))).rejects.toBeInstanceOf(DiscoveryDeferred);
    expect((await runRow(runId)).status).toBe('RUNNING');
  });

  it('fails clearly when the provider plan has no company search', async () => {
    const connectionId = await connection('fake_nodiscover_run');
    const runId = await createRun(connectionId);
    await expect(runner.run(ref(runId))).resolves.toBe('failed');
    expect(await runRow(runId)).toMatchObject({ status: 'FAILED', errorCode: 'PLAN_LIMITED' });
  });

  it('resumes a redelivered run from where it stopped, without duplicates', async () => {
    const connectionId = await connection('fake_ok_resume');
    const runId = await createRun(connectionId);
    const original = caller.call.bind(caller);
    let searches = 0;
    const spy = vi.spyOn(caller, 'call').mockImplementation(async (ctx, op) => {
      if (op.name === 'people.domain_search' && ++searches === 4) throw new Error('worker crashed');
      return original(ctx, op);
    });
    await expect(runner.run(ref(runId))).rejects.toThrow('worker crashed');
    expect((await runRow(runId)).companiesProcessed).toBe(3);
    spy.mockRestore();

    await expect(runner.run(ref(runId))).resolves.toBe('completed');
    const run = await runRow(runId);
    // 12 companies minus gmail.com and juniper-legal.test (excluded), minus empty-harbor (nobody): 9 × 5.
    expect(run).toMatchObject({ status: 'COMPLETED', companiesProcessed: 12, resultsNew: 45 });
    const discovered = await prisma.contact.findMany({
      where: { workspaceId: W.workspaceId, source: 'DISCOVERY' },
      select: { emailNormalized: true },
    });
    expect(new Set(discovered.map((c) => c.emailNormalized)).size).toBe(discovered.length);
    expect(discovered).toHaveLength(run.resultsNew);
  });

  it('skips runs that are not queued or running', async () => {
    const connectionId = await connection('fake_ok_skip');
    const runId = await createRun(connectionId);
    await prisma.discoveryRun.update({ where: { id: runId }, data: { status: 'CANCELED' } });
    await expect(runner.run(ref(runId))).resolves.toBe('skipped');
    expect(fake.calls).toHaveLength(0);
  });
});

describe('DiscoveryRunner on our own Hunter key (ADR-0055)', () => {
  it('charges 1 credit per new contact and nothing for duplicates; calls carry no connection', async () => {
    await grant(100);
    const first = await createPlatformRun();
    await expect(runner.run(ref(first))).resolves.toBe('completed');
    const run = await runRow(first);
    // 12 companies minus gmail.com and juniper-legal.test (excluded), minus empty-harbor: 9 × 5.
    expect(run).toMatchObject({ status: 'COMPLETED', resultsNew: 45, errorCode: null });
    expect(await charged()).toBe(45);
    const calls = await prisma.providerCall.findMany({
      where: { workspaceId: W.workspaceId, provider: 'hunter' },
      select: { providerConnectionId: true },
    });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.providerConnectionId === null)).toBe(true);
    expect(
      await prisma.usageLedger.count({ where: { workspaceId: W.workspaceId, status: 'RESERVED' } }),
    ).toBe(0);

    // The same people for another ICP: leads only, no new contacts, no charge.
    const otherIcp = await prisma.icp.create({
      data: { workspaceId: W.workspaceId, businessProfileId: W.ids.businessProfile, name: 'Two' },
    });
    const second = await createPlatformRun({}, otherIcp.id);
    await expect(runner.run(ref(second))).resolves.toBe('completed');
    expect((await runRow(second)).resultsNew).toBe(0);
    expect(await charged()).toBe(45);
  });

  it('charges nothing on the workspace’s own key', async () => {
    await grant(100);
    const runId = await createRun(await connection('fake_ok_byok'));
    await expect(runner.run(ref(runId))).resolves.toBe('completed');
    expect((await runRow(runId)).resultsNew).toBe(45);
    expect(await prisma.usageLedger.count({ where: { workspaceId: W.workspaceId } })).toBe(0);
  });

  it('stops with NO_CREDITS when the credits run out, keeping what it found', async () => {
    await grant(7);
    const runId = await createPlatformRun();
    await expect(runner.run(ref(runId))).resolves.toBe('completed');
    const run = await runRow(runId);
    expect(run).toMatchObject({ status: 'COMPLETED', errorCode: 'NO_CREDITS', resultsNew: 7 });
    expect(run.errorMessage).toMatch(/credits ran out/);
    expect(await charged()).toBe(7);
    expect((await credits.balance(W.workspaceId)).availableMillicredits).toBe(0n);
  });

  it('stops before any paid search with no credits at all', async () => {
    const runId = await createPlatformRun();
    await expect(runner.run(ref(runId))).resolves.toBe('completed');
    expect(await runRow(runId)).toMatchObject({ errorCode: 'NO_CREDITS', resultsNew: 0 });
    expect(domainSearches()).toBe(0);
  });

  it('never charges twice when a crashed company is retried', async () => {
    await grant(100);
    const runId = await createPlatformRun();
    const original = caller.call.bind(caller);
    let searches = 0;
    const spy = vi.spyOn(caller, 'call').mockImplementation(async (ctx, op) => {
      if (op.name === 'people.domain_search' && ++searches === 4) throw new Error('worker crashed');
      return original(ctx, op);
    });
    await expect(runner.run(ref(runId))).rejects.toThrow('worker crashed');
    spy.mockRestore();
    await expect(runner.run(ref(runId))).resolves.toBe('completed');
    const run = await runRow(runId);
    expect(run.resultsNew).toBe(45);
    expect(await charged()).toBe(45);
    expect(
      await prisma.usageLedger.count({ where: { workspaceId: W.workspaceId, status: 'RESERVED' } }),
    ).toBe(0);
  });

  it('reports our key failing as unavailable, never as the customer’s key', async () => {
    await grant(100);
    const service = asPrismaService(prisma);
    const quotaCaller = new ProviderCaller(
      service,
      vault,
      new SharedCircuitBreaker(redis, env, logger),
      new RateLimiter(redis, env),
      new ProviderCallRecorder(service),
      { for: () => fake },
      new DataSourceRecorder(service),
      logger,
      { keyFor: () => 'fake_quota_platform' },
    );
    quotaCaller.sleep = vi.fn(() => Promise.resolve());
    const quotaRunner = new DiscoveryRunner(
      service,
      quotaCaller,
      new SuppressionChecker(service, env),
      new EntitlementService(service, redis, env, logger, new AuditService(service)),
      credits,
      new EventEmitter2(),
      logger,
    );
    const runId = await createPlatformRun();
    await expect(quotaRunner.run(ref(runId))).resolves.toBe('failed');
    const run = await runRow(runId);
    expect(run).toMatchObject({ status: 'FAILED', errorCode: 'PROVIDER_UNAVAILABLE' });
    expect(run.errorMessage).toMatch(/temporarily unavailable/);
    expect(run.errorMessage).not.toMatch(/your/i);
    // The company that hit the quota was not charged; the one before it was.
    expect(await charged()).toBe(run.resultsNew);
    expect(
      await prisma.usageLedger.count({ where: { workspaceId: W.workspaceId, status: 'RESERVED' } }),
    ).toBe(0);
  });
});

describe('DiscoveryRunner on an Apollo key (ADR-0056)', () => {
  it('admits Apollo people with provenance, skipping suppressed and excluded companies before paying', async () => {
    await prisma.suppression.create({
      data: { workspaceId: W.workspaceId, domain: 'competitor.example', reason: 'COMPETITOR' },
    });
    const id = uuidv7();
    const sealed = vault.seal(W.workspaceId, id, 'fake_ok_apollo');
    await prisma.providerConnection.create({
      data: {
        id,
        workspaceId: W.workspaceId,
        provider: 'apollo',
        category: 'DATA',
        credentialsEncrypted: sealed.bytes,
        keyVersion: sealed.keyVersion,
        secretHint: sealed.hint,
        isDefault: true,
      },
    });
    const run = await prisma.discoveryRun.create({
      data: {
        workspaceId: W.workspaceId,
        businessProfileId: W.ids.businessProfile,
        icpId: W.ids.icp,
        personaIds: [],
        provider: 'apollo',
        providerConnectionId: id,
        status: 'QUEUED',
        queryPlan: plan(),
        createdByUserId: W.ownerId,
      },
    });

    await expect(runner.run(ref(run.id))).resolves.toBe('completed');

    const done = await runRow(run.id);
    // 11 companies, juniper-legal.test (excluded) removed by the adapter; competitor.example
    // suppressed before any paid call; empty-harbor.test has nobody; 8 companies × 3 people.
    expect(done).toMatchObject({
      status: 'COMPLETED',
      companiesTotal: 10,
      companiesProcessed: 10,
      resultsNew: 24,
      resultsSuppressed: 1,
      errorCode: null,
    });
    const searched = apolloFake.calls.filter((c) => c.path === '/api/v1/mixed_people/api_search');
    expect(searched).toHaveLength(9);
    // Bulk match (the paid reveal) only where the free search found someone.
    expect(apolloFake.calls.filter((c) => c.path === '/api/v1/people/bulk_match')).toHaveLength(8);
    expect(fake.calls).toEqual([]);

    const discovered = await prisma.contact.findMany({
      where: { workspaceId: W.workspaceId, source: 'DISCOVERY' },
      select: { id: true, email: true, seniority: true },
    });
    expect(discovered).toHaveLength(24);
    // Unavailable addresses and addresses at other companies are never imported.
    expect(discovered.some((c) => c.email?.startsWith('lena.varga@'))).toBe(false);
    expect(discovered.some((c) => c.email?.endsWith('@previous-employer.test'))).toBe(false);
    const provenance = await prisma.fieldProvenance.findMany({
      where: { workspaceId: W.workspaceId, contactId: { in: discovered.map((c) => c.id) } },
      select: { contactId: true, field: true, dataSourceId: true },
    });
    for (const c of discovered) {
      expect(provenance.filter((p) => p.contactId === c.id).map((p) => p.field)).toContain('email');
    }
    const sources = await prisma.dataSource.findMany({
      where: { id: { in: [...new Set(provenance.map((p) => p.dataSourceId))] } },
      select: { provider: true, providerConnectionId: true },
    });
    expect(sources.every((s) => s.provider === 'apollo' && s.providerConnectionId === id)).toBe(
      true,
    );
    // The workspace's own key: no credits.
    expect(await prisma.usageLedger.count({ where: { workspaceId: W.workspaceId } })).toBe(0);
  });
});

describe('discovery-run-stuck reconciler', () => {
  it('re-drives a lost run and fails one that keeps getting stuck', async () => {
    const connectionId = await connection('fake_ok_stuck');
    const lost = await createRun(connectionId);
    const stuck = await createRun(
      connectionId,
      {},
      (
        await prisma.icp.create({
          data: {
            workspaceId: W.workspaceId,
            businessProfileId: W.ids.businessProfile,
            name: 'Stuck ICP',
          },
        })
      ).id,
    );
    const old = new Date(Date.now() - 60 * 60_000);
    await prisma.$executeRaw`UPDATE discovery_runs SET updated_at = ${old} WHERE id = ${lost}::uuid`;
    await prisma.$executeRaw`UPDATE discovery_runs SET status = 'RUNNING', recoveries = 3, updated_at = ${old} WHERE id = ${stuck}::uuid`;
    const enqueue = vi.fn(() => Promise.resolve(true));
    const jobs = {
      state: vi.fn(() => Promise.resolve(null)),
      enqueue,
    } as unknown as DiscoveryJobs;
    const reconciler = new DiscoveryRunStuckReconciler(asPrismaService(prisma), jobs, runner);

    const result = await reconciler.run();
    expect(result.acted).toBeGreaterThanOrEqual(2);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ runId: lost }), 1);
    expect((await runRow(lost)).recoveries).toBe(1);
    expect(await runRow(stuck)).toMatchObject({ status: 'FAILED', errorCode: 'STUCK' });
  });
});
