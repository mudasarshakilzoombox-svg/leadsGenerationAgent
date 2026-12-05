// Email verification (P2.6, PRD ENR-02, ADR-0050) against real PostgreSQL and Valkey with the fake
// MillionVerifier through the real ProviderCaller and credit ledger: exactly one charge per
// address within 60 days (and a new one on day 61), statuses mapped and stored with their check,
// UNKNOWN and failed checks released, an empty balance stops the batch, and automatic
// verification honours the workspace setting and the balance.
import type { Redis } from 'ioredis';
import type { PinoLogger } from 'nestjs-pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BaseServerEnv } from '../../src/config/env.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { AuditService } from '../../src/modules/audit/index.js';
import { CreditsService } from '../../src/modules/billing/index.js';
import { SuppressionChecker, SuppressionWriter } from '../../src/modules/compliance/index.js';
import { createMillionVerifierFake } from '../../src/modules/integrations/infrastructure/providers/millionverifier/millionverifier.fake.js';
import {
  CredentialVault,
  ProviderCallRecorder,
  ProviderCaller,
  SharedCircuitBreaker,
} from '../../src/modules/integrations/index.js';
import { DataSourceRecorder } from '../../src/modules/prospecting/index.js';
import {
  type VerificationJobs,
  VerificationRunner,
  VerificationService,
} from '../../src/modules/verification/index.js';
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

const env = {
  APP_ENV: 'test',
  EMAIL_HASH_PEPPER: 'verification-int-test-email-pepper-0123456789',
} as BaseServerEnv;
const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  setContext: vi.fn(),
} as unknown as PinoLogger;
const DAY = 86_400_000;

let prisma: PrismaClient;
let redis: Redis;
let W: TenantFixture;
let credits: CreditsService;
let runner: VerificationRunner;
let service: VerificationService;
let enqueue: ReturnType<typeof vi.fn>;
let fake: ReturnType<typeof createMillionVerifierFake>;

const ref = () => ({ workspaceId: W.workspaceId, actorUserId: W.ownerId, requestId: 'test' });

async function grant(credits: number): Promise<void> {
  const milli = BigInt(credits * 1000);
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

async function contact(email: string, requested = true): Promise<string> {
  const row = await prisma.contact.create({
    data: {
      workspaceId: W.workspaceId,
      companyId: W.ids.company,
      fullName: email,
      email,
      emailNormalized: email.toLowerCase(),
      lawfulBasis: 'LEGITIMATE_INTEREST',
      source: 'MANUAL',
      verificationRequestedAt: requested ? new Date() : null,
    },
  });
  return row.id;
}

const request = (ids: string[]) =>
  prisma.contact.updateMany({
    where: { id: { in: ids } },
    data: { verificationRequestedAt: new Date() },
  });

const ledger = (status?: 'SETTLED' | 'RELEASED' | 'RESERVED') =>
  prisma.usageLedger.findMany({
    where: { workspaceId: W.workspaceId, action: 'VERIFICATION', ...(status ? { status } : {}) },
  });
const verifyCalls = () => fake.calls.filter((c) => c.path === '/api/v3/').length;
const row = (id: string) => prisma.contact.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  prisma = createTestPrisma();
  const url = process.env.VALKEY_URL;
  if (!url) throw new Error('VALKEY_URL is required for integration tests');
  redis = createRedis(url, 'commands');
  await redis.select(8);
});

beforeEach(async () => {
  await redis.flushdb();
  W = await createTenantFixture(prisma, 'verify');
  // The fixture contact has an address too; keep it out of these counts.
  await prisma.contact.update({ where: { id: W.ids.contact }, data: { emailStatus: 'VALID' } });
  fake = createMillionVerifierFake();
  const prismaService = asPrismaService(prisma);
  const caller = new ProviderCaller(
    prismaService,
    new CredentialVault(new FieldCrypto(new Map([[1, Buffer.alloc(32, 7)]]), 1)),
    new SharedCircuitBreaker(redis, env, logger),
    new RateLimiter(redis, env),
    new ProviderCallRecorder(prismaService),
    { for: () => fake },
    new DataSourceRecorder(prismaService),
    logger,
  );
  caller.sleep = vi.fn(() => Promise.resolve());
  const audit = new AuditService(prismaService);
  credits = new CreditsService(prismaService, audit, logger);
  runner = new VerificationRunner(
    prismaService,
    credits,
    caller,
    new SuppressionChecker(prismaService, env),
    new SuppressionWriter(prismaService, env),
    logger,
  );
  enqueue = vi.fn(() => Promise.resolve(true));
  service = new VerificationService(
    prismaService,
    credits,
    new SuppressionChecker(prismaService, env),
    { enqueue } as unknown as VerificationJobs,
    audit,
    new RateLimiter(redis, env),
    logger,
  );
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

describe('VerificationRunner', () => {
  it('charges one credit per address, never twice within 60 days, and again on day 61', async () => {
    await grant(10);
    const id = await contact('valid.maya@northwind.test');

    expect(await runner.run(ref())).toMatchObject({ verified: 1, fresh: 0, more: false });
    expect(await row(id)).toMatchObject({ emailStatus: 'VALID', verificationRequestedAt: null });
    expect(await ledger('SETTLED')).toHaveLength(1);
    const check = await prisma.emailVerification.findFirstOrThrow({ where: { contactId: id } });
    expect(check).toMatchObject({ provider: 'millionverifier', result: 'VALID' });
    expect(check.expiresAt.getTime() - check.checkedAt.getTime()).toBe(60 * DAY);

    // Asked again the same day and 59 days later: the stored check is re-used, no call, no charge.
    await request([id]);
    expect(await runner.run(ref())).toMatchObject({ verified: 0, fresh: 1 });
    runner.now = () => new Date(Date.now() + 59 * DAY);
    await request([id]);
    expect(await runner.run(ref())).toMatchObject({ verified: 0, fresh: 1 });
    expect(verifyCalls()).toBe(1);
    expect(await ledger('SETTLED')).toHaveLength(1);

    // Day 61: the check has expired, so the address is checked and charged again.
    runner.now = () => new Date(Date.now() + 61 * DAY);
    await request([id]);
    expect(await runner.run(ref())).toMatchObject({ verified: 1, fresh: 0 });
    expect(verifyCalls()).toBe(2);
    expect(await ledger('SETTLED')).toHaveLength(2);
    expect((await credits.balance(W.workspaceId)).availableMillicredits).toBe(8_000n);
  });

  it('a replayed batch (same day) never charges twice', async () => {
    await grant(10);
    const id = await contact('valid.replay@northwind.test');
    await runner.run(ref());
    // The marker is set again before the job notices it finished (a replay of the same work).
    await prisma.emailVerification.deleteMany({ where: { contactId: id } });
    await request([id]);
    await runner.run(ref());
    expect(await ledger('SETTLED')).toHaveLength(1);
    expect(await ledger()).toHaveLength(1);
  });

  it('maps every result; UNKNOWN is shown but not charged and never re-used', async () => {
    await grant(10);
    const ids = {
      INVALID: await contact('invalid.a@northwind.test'),
      CATCH_ALL: await contact('catchall.b@northwind.test'),
      UNKNOWN: await contact('unknown.c@northwind.test'),
      ROLE: await contact('info@northwind.test'),
      DISPOSABLE: await contact('d@mail.disposable.example'),
    };
    expect(await runner.run(ref())).toMatchObject({ verified: 5, more: false });
    for (const [status, id] of Object.entries(ids)) {
      expect((await row(id)).emailStatus, status).toBe(status);
    }
    expect(await ledger('SETTLED')).toHaveLength(4);
    expect(await ledger('RELEASED')).toHaveLength(1);
    const unknown = await prisma.emailVerification.findFirstOrThrow({
      where: { contactId: ids.UNKNOWN },
    });
    expect(unknown.expiresAt.getTime()).toBe(unknown.checkedAt.getTime());
    expect(unknown.subStatus).toBeTruthy();

    // UNKNOWN is checked again on request (released earlier, so still one charge per success).
    await request([ids.UNKNOWN]);
    expect(await runner.run(ref())).toMatchObject({ verified: 1, fresh: 0 });
    expect(await ledger('SETTLED')).toHaveLength(4);
  });

  it('INVALID and DISPOSABLE results join the suppression list (CMP-01, ADR-0051)', async () => {
    await grant(10);
    const invalid = await contact('invalid.sup@northwind.test');
    await contact('d.sup@mail.disposable.example');
    await contact('valid.sup@northwind.test');
    await runner.run(ref());
    const rows = await prisma.suppression.findMany({
      where: { workspaceId: W.workspaceId, sourceType: 'email_verification' },
      orderBy: { emailNormalized: 'asc' },
    });
    expect(rows.map((r) => [r.emailNormalized, r.reason, r.sourceType])).toEqual([
      ['d.sup@mail.disposable.example', 'INVALID_ADDRESS', 'email_verification'],
      ['invalid.sup@northwind.test', 'INVALID_ADDRESS', 'email_verification'],
    ]);
    expect(rows.find((r) => r.emailNormalized?.startsWith('invalid'))?.sourceId).toBe(invalid);

    // A later fresh copy of the same result adds nothing twice.
    await request([invalid]);
    await runner.run(ref());
    expect(
      await prisma.suppression.count({
        where: { workspaceId: W.workspaceId, sourceType: 'email_verification' },
      }),
    ).toBe(2);
  });

  it('a contact suppressed after its request is skipped and never charged', async () => {
    await grant(10);
    const id = await contact('valid.later@northwind.test');
    await new SuppressionWriter(asPrismaService(prisma), env).add(
      W.workspaceId,
      [{ kind: 'EMAIL', email: 'Valid.Later@northwind.test' }],
      { reason: 'MANUAL', sourceType: 'manual' },
    );
    expect(await runner.run(ref())).toMatchObject({ verified: 0, fresh: 0, more: false });
    expect(verifyCalls()).toBe(0);
    expect(await ledger()).toHaveLength(0);
    expect(await row(id)).toMatchObject({
      emailStatus: 'UNVERIFIED',
      verificationRequestedAt: null,
    });

    // A suppressed domain covers its addresses and subdomains too.
    const sub = await contact('valid.sub@eu.blocked-domain.test');
    await new SuppressionWriter(asPrismaService(prisma), env).add(
      W.workspaceId,
      [{ kind: 'DOMAIN', domain: 'blocked-domain.test' }],
      { reason: 'COMPETITOR', sourceType: 'manual' },
    );
    await runner.run(ref());
    expect(verifyCalls()).toBe(0);
    expect(await ledger()).toHaveLength(0);
    expect(await row(sub)).toMatchObject({ verificationRequestedAt: null });
  });

  it('a contact whose company was excluded after its request is skipped and never charged (Gate 2 F1)', async () => {
    await grant(10);
    const id = await contact('valid.excluded@northwind.test');
    await prisma.company.update({ where: { id: W.ids.company }, data: { status: 'EXCLUDED' } });
    expect(await runner.run(ref())).toMatchObject({ verified: 0, fresh: 0, more: false });
    expect(verifyCalls()).toBe(0);
    expect(await ledger()).toHaveLength(0);
    expect(await row(id)).toMatchObject({
      emailStatus: 'UNVERIFIED',
      verificationRequestedAt: null,
    });
  });

  it('a failed check releases its credit and keeps the contact pending for the retry', async () => {
    await grant(10);
    const id = await contact('mverror.x@northwind.test');
    await expect(runner.run(ref())).rejects.toMatchObject({ kind: 'UNAVAILABLE' });
    expect(await ledger('RELEASED')).toHaveLength(1);
    expect(await ledger('SETTLED')).toHaveLength(0);
    expect(await row(id)).toMatchObject({ emailStatus: 'UNVERIFIED' });
    expect((await row(id)).verificationRequestedAt).not.toBeNull();
    expect((await credits.balance(W.workspaceId)).availableMillicredits).toBe(10_000n);

    // The job gave up: the marker is cleared, the contact stays unverified.
    await runner.giveUp(ref());
    expect(await row(id)).toMatchObject({
      emailStatus: 'UNVERIFIED',
      verificationRequestedAt: null,
    });
  });

  it('stops when the balance runs out: the rest stay unverified, nothing is charged twice', async () => {
    await grant(2);
    const ids = [
      await contact('valid.one@northwind.test'),
      await contact('valid.two@northwind.test'),
      await contact('valid.three@northwind.test'),
    ];
    expect(await runner.run(ref())).toMatchObject({ verified: 2, stopped: 'NO_CREDITS' });
    const statuses = await Promise.all(ids.map(async (id) => (await row(id)).emailStatus));
    expect(statuses.sort()).toEqual(['UNVERIFIED', 'VALID', 'VALID']);
    expect(
      await prisma.contact.count({
        where: { workspaceId: W.workspaceId, verificationRequestedAt: { not: null } },
      }),
    ).toBe(0);
    expect((await credits.balance(W.workspaceId)).availableMillicredits).toBe(0n);
  });

  it('a platform key the verifier rejects stops the batch without charging', async () => {
    await grant(5);
    const id = await contact('valid.key@northwind.test');
    const rejecting = new VerificationRunner(
      asPrismaService(prisma),
      credits,
      new ProviderCaller(
        asPrismaService(prisma),
        new CredentialVault(new FieldCrypto(new Map([[1, Buffer.alloc(32, 7)]]), 1)),
        new SharedCircuitBreaker(redis, env, logger),
        new RateLimiter(redis, env),
        new ProviderCallRecorder(asPrismaService(prisma)),
        { for: () => fake },
        new DataSourceRecorder(asPrismaService(prisma)),
        logger,
        { keyFor: () => 'fake_nocredits_platform' },
      ),
      new SuppressionChecker(asPrismaService(prisma), env),
      new SuppressionWriter(asPrismaService(prisma), env),
      logger,
    );
    expect(await rejecting.run(ref())).toMatchObject({
      verified: 0,
      stopped: 'VERIFIER_UNAVAILABLE',
    });
    expect(await ledger('SETTLED')).toHaveLength(0);
    expect(await row(id)).toMatchObject({
      emailStatus: 'UNVERIFIED',
      verificationRequestedAt: null,
    });
  });
});

describe('VerificationService.autoSweep (ENR-02 AC1)', () => {
  it('marks unverified contacts up to what the balance pays for, and enqueues one job', async () => {
    await grant(2);
    for (const n of [1, 2, 3]) await contact(`valid.auto${n}@northwind.test`, false);
    expect(await service.autoSweep(W.workspaceId, null)).toBe(2);
    expect(enqueue).toHaveBeenCalledTimes(1);
    // Already pending ones count against the balance: nothing more to mark.
    expect(await service.autoSweep(W.workspaceId, null)).toBe(0);
  });

  it('does nothing when the workspace turned automatic verification off', async () => {
    await grant(5);
    await contact('valid.off@northwind.test', false);
    await prisma.workspace.update({
      where: { id: W.workspaceId },
      data: { settings: { autoVerify: false } },
    });
    expect(await service.autoSweep(W.workspaceId, null)).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('never marks contacts of an excluded or do-not-contact company (Gate 2 F1)', async () => {
    await grant(5);
    await contact('valid.skip@northwind.test', false);
    await prisma.company.update({
      where: { id: W.ids.company },
      data: { status: 'DO_NOT_CONTACT' },
    });
    expect(await service.autoSweep(W.workspaceId, null)).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
    // A contact without a company is still verified.
    const loose = await prisma.contact.create({
      data: {
        workspaceId: W.workspaceId,
        fullName: 'loose',
        email: 'valid.loose@elsewhere.test',
        emailNormalized: 'valid.loose@elsewhere.test',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'MANUAL',
      },
    });
    expect(await service.autoSweep(W.workspaceId, null)).toBe(1);
    expect((await row(loose.id)).verificationRequestedAt).not.toBeNull();
  });

  it('marks nothing when there are no credits to pay for the checks', async () => {
    await contact('valid.broke@northwind.test', false);
    expect(await service.autoSweep(W.workspaceId, null)).toBe(0);
  });

  it('ensureFresh re-queues contacts whose last check is older than the window', async () => {
    const id = await contact('valid.old@northwind.test', false);
    await prisma.contact.update({
      where: { id },
      data: { emailStatus: 'VALID', emailVerifiedAt: new Date(Date.now() - 61 * DAY) },
    });
    const recent = await contact('valid.recent@northwind.test', false);
    await prisma.contact.update({
      where: { id: recent },
      data: { emailStatus: 'VALID', emailVerifiedAt: new Date(Date.now() - DAY) },
    });
    expect(await service.ensureFresh(W.workspaceId, [id, recent], null)).toBe(1);
    expect((await row(id)).verificationRequestedAt).not.toBeNull();
    expect((await row(recent)).verificationRequestedAt).toBeNull();
  });
});
