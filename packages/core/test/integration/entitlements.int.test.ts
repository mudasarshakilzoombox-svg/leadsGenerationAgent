// EntitlementService against real PostgreSQL and Valkey (P5.3, PRD §8.3, ADR-0070): plan, add-ons
// and custom limits; one below, at and above every counted limit; the last slot taken once by
// parallel writers; and a cache that never decides.
import { AuditService } from '../../src/modules/audit/audit.service.js';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import type { PinoLogger } from 'nestjs-pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BaseServerEnv } from '../../src/config/env.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { type CountedLimit, EntitlementService } from '../../src/modules/billing/index.js';
import { PLANS } from '../../src/platform/billing/plans.js';
import { createTenantClient } from '../../src/tenancy/tenant-client.js';
import {
  asPrismaService,
  createTenantFixture,
  createTestPrisma,
  destroyTenantFixture,
  type TenantFixture,
} from './fixtures.js';

const env = { APP_ENV: 'test' } as BaseServerEnv;
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as PinoLogger;

let prisma: PrismaClient;
let redis: Redis;
let service: EntitlementService;
let W: TenantFixture;
let O: TenantFixture;

beforeAll(() => {
  prisma = createTestPrisma();
  const url = process.env.VALKEY_URL;
  if (!url) throw new Error('VALKEY_URL is required for integration tests');
  redis = new Redis(url);
  service = new EntitlementService(
    asPrismaService(prisma),
    redis,
    env,
    logger,
    new AuditService(asPrismaService(prisma)),
  );
});

beforeEach(async () => {
  vi.clearAllMocks();
  W = await createTenantFixture(prisma, 'entitlements');
  O = await createTenantFixture(prisma, 'entitlements-other');
  await prisma.workspace.update({ where: { id: W.workspaceId }, data: { planKey: 'starter' } });
});

afterEach(async () => {
  await destroyTenantFixture(prisma, W);
  await destroyTenantFixture(prisma, O);
});

afterAll(async () => {
  await redis.quit();
  await prisma.$disconnect();
});

const custom = (key: string, value: bigint | null, expiresAt: Date | null = null) =>
  prisma.entitlement.create({
    data: { workspaceId: W.workspaceId, key, value, expiresAt, source: 'OVERRIDE' },
  });

/** A transaction that adds one if `used` leaves room, as every writer does. */
const attempt = (key: CountedLimit, used: number) =>
  createTenantClient(prisma, W.workspaceId).$transaction((tx) =>
    service.assertRoom(tx, W.workspaceId, key, () => Promise.resolve(used), 'Do something.'),
  );

describe('limits', () => {
  it('adds bought seats and mailboxes, and lets a custom limit win until it expires', async () => {
    await prisma.subscription.deleteMany({ where: { workspaceId: W.workspaceId } });
    await prisma.subscription.create({
      data: {
        workspaceId: W.workspaceId,
        planKey: 'starter',
        provider: 'MANUAL',
        status: 'ACTIVE',
        extraSeats: 2,
        extraMailboxes: 1,
      },
    });
    const plan = PLANS.starter.limits;
    expect(await service.fresh(W.workspaceId)).toMatchObject({
      seats: plan.seats + 2,
      mailboxes: plan.mailboxes + 1,
      contactsStored: plan.contactsStored,
    });
    await custom('seats', 9n);
    await custom('mailboxes', 99n, new Date(Date.now() - 1000));
    await custom('activeCampaigns', null);
    expect(await service.fresh(W.workspaceId)).toMatchObject({
      seats: 9,
      mailboxes: plan.mailboxes + 1,
      activeCampaigns: null,
    });
    // Another workspace is never affected.
    expect((await service.fresh(O.workspaceId)).seats).not.toBe(9);
  });

  it.each(['seats', 'mailboxes', 'businessProfiles', 'contactsStored', 'activeCampaigns'] as const)(
    '%s: allows one below the limit, refuses at and above it',
    async (key) => {
      await custom(key, 3n);
      await expect(attempt(key, 2)).resolves.toMatchObject({ left: 1 });
      for (const used of [3, 4]) {
        await expect(attempt(key, used)).rejects.toMatchObject({
          code: 'QUOTA_EXCEEDED',
          extensions: { limit: { key, used, limit: 3 } },
        });
      }
      await prisma.entitlement.updateMany({
        where: { workspaceId: W.workspaceId, key },
        data: { value: null },
      });
      await expect(attempt(key, 1_000_000)).resolves.toMatchObject({ limit: null, left: Infinity });
    },
  );
});

describe('parallel writers', () => {
  it('never pass the limit together', async () => {
    const where = { deletedAt: null };
    const db = createTenantClient(prisma, W.workspaceId);
    const start = await db.contact.count({ where });
    await custom('contactsStored', BigInt(start + 4));
    const write = () =>
      db.$transaction(
        async (tx) => {
          const room = await service.room(tx, W.workspaceId, 'contactsStored', () =>
            tx.contact.count({ where }),
          );
          const n = Math.min(3, room.left);
          for (let i = 0; i < n; i++) {
            await tx.contact.create({
              data: {
                workspaceId: W.workspaceId,
                firstName: 'Race',
                lastName: randomUUID(),
                source: 'MANUAL',
                lawfulBasis: 'CUSTOMER_PROVIDED',
              },
            });
          }
          return n;
        },
        { maxWait: 20_000, timeout: 20_000 },
      );
    const added = await Promise.all([write(), write(), write(), write()]);
    expect(added.reduce((a, b) => a + b, 0)).toBe(4);
    expect(await db.contact.count({ where })).toBe(start + 4);
  });
});

describe('cache', () => {
  it('serves screens, is cleared by invalidate, and never decides', async () => {
    const before = await service.get(W.workspaceId);
    expect(before.seats).toBe(PLANS.starter.limits.seats);
    await prisma.workspace.update({ where: { id: W.workspaceId }, data: { planKey: 'growth' } });
    // Still the old answer for screens, already the new one for every check.
    expect((await service.get(W.workspaceId)).seats).toBe(PLANS.starter.limits.seats);
    await expect(attempt('seats', PLANS.starter.limits.seats)).resolves.toMatchObject({
      limit: PLANS.growth.limits.seats,
    });
    await service.invalidate(W.workspaceId);
    expect(await service.get(W.workspaceId)).toEqual(await service.fresh(W.workspaceId));
  });

  it('does not outlive a custom limit', async () => {
    await custom('seats', 40n, new Date(Date.now() + 700));
    expect((await service.get(W.workspaceId)).seats).toBe(40);
    await new Promise((r) => setTimeout(r, 900));
    expect((await service.get(W.workspaceId)).seats).toBe(PLANS.starter.limits.seats);
  });

  it('reads the database when Valkey is down', async () => {
    const down = {
      get: () => Promise.reject(new Error('down')),
      set: () => Promise.reject(new Error('down')),
      del: () => Promise.reject(new Error('down')),
    } as unknown as Redis;
    const offline = new EntitlementService(
      asPrismaService(prisma),
      down,
      env,
      logger,
      new AuditService(asPrismaService(prisma)),
    );
    expect((await offline.get(W.workspaceId)).seats).toBe(PLANS.starter.limits.seats);
    await expect(offline.invalidate(W.workspaceId)).resolves.toBeUndefined();
  });
});
