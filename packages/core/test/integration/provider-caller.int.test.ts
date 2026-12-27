// ProviderCaller (ADR-0044) against real PostgreSQL and Valkey: retries and backoff, Retry-After,
// the shared circuit breaker, the per-key rate limit, metering, connection health, provenance,
// and the credential re-encrypt / metering purge reconcilers.
import type { Redis } from 'ioredis';
import type { PinoLogger } from 'nestjs-pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BaseServerEnv } from '../../src/config/env.js';
import { uuidv7 } from '../../src/database/uuidv7.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import {
  CredentialVault,
  type CredentialCheck,
  ProviderCallRecorder,
  ProviderCaller,
  ProviderCallsPurgeReconciler,
  ProviderCredentialReencryptReconciler,
  ProviderError,
  type ProviderHttpResponse,
  type ProviderOperation,
  type ProviderRequest,
  type ProviderTransport,
  SharedCircuitBreaker,
} from '../../src/modules/integrations/index.js';
import { DataSourceRecorder } from '../../src/modules/prospecting/index.js';
import { RateLimiter } from '../../src/platform/rate-limit/rate-limiter.js';
import { valkeyKey } from '../../src/queue/jobs.js';
import { createRedis } from '../../src/redis/redis.js';
import { FieldCrypto } from '../../src/security/field-crypto.js';
import {
  asPrismaService,
  createTenantFixture,
  createTestPrisma,
  destroyTenantFixture,
  type TenantFixture,
} from './fixtures.js';

const env = { APP_ENV: 'test' } as BaseServerEnv;
const warn = vi.fn();
const logger = {
  info: vi.fn(),
  warn,
  error: vi.fn(),
  setContext: vi.fn(),
} as unknown as PinoLogger;
const key1 = Buffer.alloc(32, 3);
const key2 = Buffer.alloc(32, 4);
const vaultV1 = new CredentialVault(new FieldCrypto(new Map([[1, key1]]), 1));
const vaultV2 = new CredentialVault(
  new FieldCrypto(
    new Map([
      [1, key1],
      [2, key2],
    ]),
    2,
  ),
);
const SECRET = 'live-like-test-key-0001';

/** A transport that answers from a script, recording the requests it saw. */
class ScriptedTransport implements ProviderTransport {
  readonly requests: ProviderRequest[] = [];
  private script: Array<{ status: number; body?: unknown; headers?: Record<string, string> }> = [];

  queue(...steps: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>) {
    this.script.push(...steps);
  }

  send(request: ProviderRequest): Promise<ProviderHttpResponse> {
    this.requests.push(request);
    const step = this.script.shift() ?? { status: 200, body: { data: { plan_name: 'Free' } } };
    return Promise.resolve({
      status: step.status,
      header: (name: string) => step.headers?.[name.toLowerCase()] ?? null,
      body: step.body ?? null,
    });
  }
}

const TEST_OP: ProviderOperation<CredentialCheck> = {
  name: 'account.test',
  run: (adapter, http) => adapter.testCredentials(http),
};
const DATA_OP: ProviderOperation<CredentialCheck> = {
  ...TEST_OP,
  name: 'people.search',
  yieldsData: true,
  units: () => 2,
  costMicros: () => 1_500n,
};
const down = { status: 503, body: { errors: [{ details: 'Down for maintenance' }] } };

let prisma: PrismaClient;
let redis: Redis;
let A: TenantFixture;
let transport: ScriptedTransport;
let caller: ProviderCaller;
let connectionId: string;

function makeCaller(vault = vaultV1): ProviderCaller {
  const service = asPrismaService(prisma);
  const c = new ProviderCaller(
    service,
    vault,
    new SharedCircuitBreaker(redis, env, logger),
    new RateLimiter(redis, env),
    new ProviderCallRecorder(service),
    { for: () => transport },
    new DataSourceRecorder(service),
    logger,
  );
  c.sleep = vi.fn(() => Promise.resolve());
  return c;
}

/** A second key in the same workspace needs another category (one active DATA key per provider). */
async function createConnection(
  vault = vaultV1,
  secret = SECRET,
  category: 'DATA' | 'VERIFICATION' = 'DATA',
): Promise<string> {
  const id = uuidv7();
  const sealed = vault.seal(A.workspaceId, id, secret);
  await prisma.providerConnection.create({
    data: {
      id,
      workspaceId: A.workspaceId,
      provider: 'hunter',
      category,
      credentialsEncrypted: sealed.bytes,
      keyVersion: sealed.keyVersion,
      secretHint: sealed.hint,
    },
  });
  return id;
}

const ctx = () => ({ workspaceId: A.workspaceId, provider: 'hunter', connectionId });

async function failure(promise: Promise<unknown>): Promise<ProviderError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ProviderError);
  return error as ProviderError;
}

async function calls() {
  return prisma.providerCall.findMany({
    where: { providerConnectionId: connectionId },
    orderBy: { createdAt: 'asc' },
  });
}

beforeAll(async () => {
  prisma = createTestPrisma();
  const url = process.env.VALKEY_URL;
  if (!url) throw new Error('VALKEY_URL is required for integration tests');
  redis = createRedis(url, 'commands');
  // A dedicated Valkey database, so this file's breaker state never meets other suites.
  await redis.select(5);
  A = await createTenantFixture(prisma, 'provider-caller');
});

beforeEach(async () => {
  await redis.flushdb();
  transport = new ScriptedTransport();
  caller = makeCaller();
  // data_sources keep provenance (FK NO ACTION), so clear them before the connections.
  await prisma.dataSource.deleteMany({ where: { workspaceId: A.workspaceId, provider: 'hunter' } });
  await prisma.providerConnection.deleteMany({
    where: { workspaceId: A.workspaceId, provider: 'hunter' },
  });
  connectionId = await createConnection();
});

afterEach(() => vi.clearAllMocks());

afterAll(async () => {
  await destroyTenantFixture(prisma, A);
  await redis.flushdb();
  redis.disconnect();
  await prisma.$disconnect();
});

describe('ProviderCaller', () => {
  it('decrypts the stored key, sends it as a header and meters the call', async () => {
    const result = await caller.call(ctx(), TEST_OP);
    expect(result.value).toEqual({ plan: 'Free' });
    expect(result.attempts).toBe(1);
    const [request] = transport.requests;
    expect(request?.headers?.['x-api-key']).toBe(SECRET);
    expect(request?.url).toBe('https://api.hunter.io/v2/account');
    expect(request?.url).not.toContain(SECRET);
    const [row] = await calls();
    expect(row).toMatchObject({
      workspaceId: A.workspaceId,
      provider: 'hunter',
      operation: 'account.test',
      status: 'SUCCESS',
      attempts: 1,
      httpStatus: 200,
    });
    const conn = await prisma.providerConnection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(conn.lastUsedAt).not.toBeNull();
  });

  it('retries a 503 with backoff, then succeeds (one metering row, attempts=2)', async () => {
    transport.queue(down);
    const result = await caller.call(ctx(), TEST_OP);
    expect(result.attempts).toBe(2);
    expect(caller.sleep).toHaveBeenCalledTimes(1);
    const rows = await calls();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'SUCCESS', attempts: 2 });
  });

  it("honours the provider's Retry-After on a 429", async () => {
    transport.queue({
      status: 429,
      headers: { 'retry-after': '3' },
      body: { errors: [{ details: 'slow down' }] },
    });
    await caller.call(ctx(), TEST_OP);
    expect(caller.sleep).toHaveBeenCalledWith(3_000);
  });

  it('stops after maxAttempts and records the outage', async () => {
    transport.queue(down, down, down);
    const error = await failure(caller.call(ctx(), TEST_OP));
    expect(error.kind).toBe('UNAVAILABLE');
    expect(transport.requests).toHaveLength(3);
    const [row] = await calls();
    expect(row).toMatchObject({
      status: 'PROVIDER_ERROR',
      attempts: 3,
      errorCode: 'PROVIDER_UNAVAILABLE',
    });
    const conn = await prisma.providerConnection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(conn.status).toBe('ACTIVE'); // an outage is not the customer's key's fault
    expect(conn.lastErrorMessage).toBe('Down for maintenance');
  });

  it('marks the connection ERROR on a rejected key, with the provider message, without opening the breaker', async () => {
    for (let i = 0; i < 6; i++) {
      transport.queue({
        status: 401,
        body: { errors: [{ details: `No user found for the API key ${SECRET}` }] },
      });
      const error = await failure(caller.call(ctx(), TEST_OP));
      expect(error.kind).toBe('AUTH');
    }
    expect(transport.requests).toHaveLength(6); // never retried
    const conn = await prisma.providerConnection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(conn.status).toBe('ERROR');
    expect(conn.lastErrorCode).toBe('PROVIDER_AUTH');
    expect(conn.lastErrorMessage).toBe('No user found for the API key [redacted]');
    expect(await new SharedCircuitBreaker(redis, env, logger).state('hunter')).toBe('closed');

    // A working call afterwards heals the connection.
    await caller.call(ctx(), TEST_OP);
    const healed = await prisma.providerConnection.findUniqueOrThrow({
      where: { id: connectionId },
    });
    expect(healed).toMatchObject({ status: 'ACTIVE', lastErrorCode: null, lastErrorMessage: null });
  });

  it('opens the shared breaker after 5 failed calls, for every process, then half-opens', async () => {
    for (let i = 0; i < 5; i++) {
      transport.queue(down, down, down);
      await failure(caller.call(ctx(), TEST_OP));
    }
    const sent = transport.requests.length;
    // Another process (another caller instance, same Valkey) is refused without a request.
    const other = makeCaller();
    const refused = await failure(other.call(ctx(), TEST_OP));
    expect(refused.kind).toBe('CIRCUIT_OPEN');
    expect(refused.retryAfterSeconds).toBeGreaterThan(0);
    expect(transport.requests).toHaveLength(sent);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'hunter', failures: 5 }),
      'provider.circuit_open',
    );
    const rows = await calls();
    expect(rows.at(-1)).toMatchObject({ status: 'CIRCUIT_OPEN', attempts: 0 });

    // Cool-down over: exactly one probe passes; its success closes the breaker.
    await redis.del(valkeyKey(env, 'cb', 'hunter', 'open'));
    const breaker = new SharedCircuitBreaker(redis, env, logger);
    expect(await breaker.state('hunter')).toBe('half-open');
    await caller.call(ctx(), TEST_OP);
    expect(await breaker.state('hunter')).toBe('closed');
  });

  it('re-opens when the half-open probe fails', async () => {
    const breaker = new SharedCircuitBreaker(redis, env, logger);
    for (let i = 0; i < 5; i++) await breaker.failure('hunter', false);
    await redis.del(valkeyKey(env, 'cb', 'hunter', 'open'));
    transport.queue(down, down, down);
    await failure(caller.call(ctx(), TEST_OP));
    expect(await breaker.state('hunter')).toBe('open');
  });

  it('rate-limits per (provider, key), not per provider', async () => {
    // Fill this connection's window (rpm 300).
    await redis.set(valkeyKey(env, 'rl', 'prov:hunter', connectionId), '300', 'PX', 60_000);
    const limited = await failure(caller.call({ ...ctx(), interactive: true }, TEST_OP));
    expect(limited.kind).toBe('RATE_LIMITED');
    expect(transport.requests).toHaveLength(0);
    const other = await createConnection(vaultV1, 'second-key-000000', 'VERIFICATION');
    await expect(caller.call({ ...ctx(), connectionId: other }, TEST_OP)).resolves.toBeTruthy();
  });

  it('records provenance for calls that return data', async () => {
    const result = await caller.call(
      { ...ctx(), provenance: { type: 'PROVIDER_API', lawfulBasis: 'LEGITIMATE_INTEREST' } },
      DATA_OP,
    );
    expect(result.dataSourceId).not.toBeNull();
    const source = await prisma.dataSource.findUniqueOrThrow({
      where: { id: result.dataSourceId! },
    });
    expect(source).toMatchObject({
      workspaceId: A.workspaceId,
      type: 'PROVIDER_API',
      provider: 'hunter',
      providerConnectionId: connectionId,
      lawfulBasis: 'LEGITIMATE_INTEREST',
      costMicros: 1_500n,
    });
    const [row] = await calls();
    expect(row).toMatchObject({ units: 2, costMicros: 1_500n, dataSourceId: result.dataSourceId });
  });

  it('tests an unsaved key without touching any connection', async () => {
    const result = await caller.call(
      {
        workspaceId: A.workspaceId,
        provider: 'hunter',
        credential: 'unsaved-key-123456',
        entityType: 'provider_connection',
        entityId: uuidv7(),
      },
      TEST_OP,
    );
    expect(result.value.plan).toBe('Free');
    expect(transport.requests[0]?.headers?.['x-api-key']).toBe('unsaved-key-123456');
  });

  it('refuses a revoked connection', async () => {
    await prisma.providerConnection.update({
      where: { id: connectionId },
      data: { status: 'REVOKED', revokedAt: new Date(), credentialsEncrypted: null },
    });
    const error = await failure(caller.call(ctx(), TEST_OP));
    expect(error.kind).toBe('NOT_CONNECTED');
    expect(transport.requests).toHaveLength(0);
  });

  it('refuses a ciphertext copied from another connection (AAD)', async () => {
    const other = await createConnection(vaultV1, 'another-key-999999', 'VERIFICATION');
    const stolen = await prisma.providerConnection.findUniqueOrThrow({ where: { id: other } });
    await prisma.providerConnection.update({
      where: { id: connectionId },
      data: { credentialsEncrypted: stolen.credentialsEncrypted },
    });
    const error = await failure(caller.call(ctx(), TEST_OP));
    expect(error.kind).toBe('BAD_REQUEST');
    expect(transport.requests).toHaveLength(0);
  });
});

describe('integrations reconcilers', () => {
  it('re-encrypts credentials stored under an old key version', async () => {
    const reconciler = new ProviderCredentialReencryptReconciler(
      asPrismaService(prisma),
      vaultV2,
      logger,
    );
    const result = await reconciler.run();
    expect(result.acted).toBeGreaterThanOrEqual(1);
    const row = await prisma.providerConnection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(row.keyVersion).toBe(2);
    expect(vaultV2.open(A.workspaceId, connectionId, row.credentialsEncrypted!)).toBe(SECRET);
    // Idempotent: nothing left on version 1 for this connection.
    await reconciler.run();
    const again = await prisma.providerConnection.findUniqueOrThrow({
      where: { id: connectionId },
    });
    expect(again.keyVersion).toBe(2);
  });

  it('purges metering rows older than 90 days only', async () => {
    const old = await prisma.providerCall.create({
      data: {
        workspaceId: A.workspaceId,
        provider: 'hunter',
        operation: 'account.test',
        status: 'SUCCESS',
        createdAt: new Date(Date.now() - 91 * 86_400_000),
      },
    });
    const recent = await prisma.providerCall.create({
      data: {
        workspaceId: A.workspaceId,
        provider: 'hunter',
        operation: 'account.test',
        status: 'SUCCESS',
      },
    });
    await new ProviderCallsPurgeReconciler(asPrismaService(prisma)).run();
    expect(await prisma.providerCall.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await prisma.providerCall.findUnique({ where: { id: recent.id } })).not.toBeNull();
  });
});
