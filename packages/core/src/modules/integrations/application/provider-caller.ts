import { setTimeout as delay } from 'node:timers/promises';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { KillSwitches } from '../../../platform/kill-switches/kill-switches.js';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import {
  backoffDelay,
  countsTowardBreaker,
  DEFAULT_BACKOFF,
  errorCodeOf,
  INTERACTIVE_BACKOFF,
  isRetryable,
  outcomeOf,
} from '../domain/index.js';
import type { ProviderAdapter } from '../infrastructure/adapter.js';
import { ProviderCallRecorder } from '../infrastructure/provider-call-recorder.js';
import { ProviderError } from '../infrastructure/provider-error.js';
import { ProviderHttp } from '../infrastructure/provider-http.js';
import { providerAdapter } from '../infrastructure/provider-adapters.js';
import {
  type ProviderDefinition,
  providerDefinition,
} from '../infrastructure/provider-registry.js';
import { SharedCircuitBreaker } from '../infrastructure/shared-circuit-breaker.js';
import { PROVIDER_TRANSPORTS, type ProviderTransports } from '../infrastructure/transport.js';
import { CredentialVault } from './credential-vault.js';
import { PROVENANCE_SINK, type ProvenanceRequest, type ProvenanceSink } from './provenance.js';
import {
  PLATFORM_CREDENTIALS,
  type PlatformCredentials,
  platformCredentialsFromEnv,
} from './platform-credentials.js';

export interface ProviderCallContext {
  workspaceId: string;
  provider: string;
  /**
   * The stored connection whose key is used (decrypted only for this call). Not used for
   * platform providers (`credentialSource: 'platform'`), whose key comes from the server env.
   */
  connectionId?: string | undefined;
  /** An unsaved key being tested before it is stored (add, rotate). Never stored or logged here. */
  credential?: string | undefined;
  /**
   * Use our own key for a BYOK provider with a platform fallback (Hunter, ADR-0055). The caller
   * has decided the workspace has no key of its own and reserves credits for the call.
   */
  platform?: true | undefined;
  actorUserId?: string | null | undefined;
  /** What the call is about, for attribution (e.g. `provider_connection`, `discovery_run`). */
  entityType?: string | null | undefined;
  entityId?: string | null | undefined;
  backgroundJobId?: string | null | undefined;
  /** Set for calls that return personal or company data (INTEGRATIONS.md §1.2). */
  provenance?: ProvenanceRequest | undefined;
  /** A user is waiting: fewer attempts, short waits, no long Retry-After sleeps. */
  interactive?: boolean | undefined;
}

export interface ProviderOperation<T> {
  /** Stable name for metering, e.g. `account.test`, `email.find`. */
  name: string;
  run(adapter: ProviderAdapter, http: ProviderHttp): Promise<T>;
  /** Records returned, for metering. */
  units?(value: T): number;
  /** The provider's own cost for this call, when known. */
  costMicros?(value: T): bigint | null;
  /** The call returns personal or company data, so provenance is recorded. */
  yieldsData?: boolean;
  /**
   * A tighter per-key limit for this operation (requests per minute) on top of the provider's,
   * e.g. Hunter Discover allows 50/min while the rest of the API allows 500/min.
   */
  rpm?: number;
  /**
   * At most this many attempts, below the provider's own limit. `1` for calls with an external
   * effect that must never repeat (an email send, ADR-0023/ADR-0060).
   */
  maxAttempts?: number;
}

export interface ProviderCallResult<T> {
  value: T;
  callId: string | null;
  /** `data_sources` id when provenance was recorded. */
  dataSourceId: string | null;
  attempts: number;
}

/** If our own per-key limiter says wait at most this long, wait instead of failing. */
const MAX_LIMITER_WAIT_MS = 2_000;
const INTERACTIVE_TIMEOUT_MS = 10_000;

/**
 * The one wrapper every third-party provider call goes through (AGENTS.md rule 8,
 * INTEGRATIONS.md §1.2, ADR-0044):
 * 1. circuit breaker per provider (shared in Valkey);
 * 2. the key: decrypted from the vault for a stored connection, or the unsaved key under test;
 * 3. shared rate limit per (provider, key) in Valkey;
 * 4. attempts with a timeout, exponential backoff with jitter, honouring Retry-After;
 * 5. response normalisation (the adapter's Zod schema, through ProviderHttp);
 * 6. metering: one `provider_calls` row per call, success or not;
 * 7. connection health: `last_used_at`, or ERROR with the provider's message on a rejected key;
 * 8. provenance: a `data_sources` row for calls that return data.
 * Logs carry the provider, connection id and outcome only.
 */
@Injectable()
export class ProviderCaller {
  /** Replaceable in tests. */
  sleep: (ms: number) => Promise<void> = (ms) => delay(ms);

  constructor(
    private readonly prisma: PrismaService,
    private readonly vault: CredentialVault,
    private readonly breaker: SharedCircuitBreaker,
    private readonly limiter: RateLimiter,
    private readonly recorder: ProviderCallRecorder,
    @Inject(PROVIDER_TRANSPORTS) private readonly transports: ProviderTransports,
    @Inject(PROVENANCE_SINK) private readonly provenance: ProvenanceSink,
    @InjectPinoLogger(ProviderCaller.name) private readonly logger: PinoLogger,
    // Last so tests can construct the caller without it (fake keys); Nest always injects it.
    @Inject(PLATFORM_CREDENTIALS)
    private readonly platformCredentials: PlatformCredentials = platformCredentialsFromEnv({
      INTEGRATIONS_MODE: 'fake',
    }),
    // Super Admin PROVIDER switches (PRD SA-03, ADR-0062); optional for tests.
    @Optional() @Inject(KillSwitches) private readonly killSwitches: KillSwitches | null = null,
  ) {}

  async call<T>(
    ctx: ProviderCallContext,
    op: ProviderOperation<T>,
  ): Promise<ProviderCallResult<T>> {
    const def = providerDefinition(ctx.provider);
    const adapter = providerAdapter(ctx.provider);
    if (!def || !adapter) throw new Error(`No adapter for provider ${ctx.provider}`);
    if (ctx.platform && def.platformFallback !== true) {
      throw new Error(`${def.key} has no platform key fallback`);
    }
    const platform = def.credentialSource === 'platform' || ctx.platform === true;
    if (!platform && !ctx.connectionId && ctx.credential === undefined) {
      throw new Error('A provider call needs a connection or a credential');
    }
    // OAuth tokens are opened by the mailboxes module (MailboxCredentials), never loaded here.
    if (def.credentialSource === 'oauth' && ctx.credential === undefined) {
      throw new Error('An OAuth provider call needs the token');
    }

    const started = Date.now();
    let attempts = 0;
    let probe = false;
    let value: T | undefined;
    let failure: ProviderError | null = null;
    let secret: string | undefined;

    try {
      if (await this.killSwitches?.providerDisabled(def.key)) {
        // A switched-off provider fails like an open circuit, which every caller handles.
        throw new ProviderError('CIRCUIT_OPEN', {
          provider: def.key,
          retryAfterSeconds: 300,
          providerMessage: `${def.name} is switched off for now. Try again later.`,
        });
      }
      const gate = await this.breaker.allow(def.key);
      if (!gate.allowed) {
        throw new ProviderError('CIRCUIT_OPEN', {
          provider: def.key,
          retryAfterSeconds: gate.retryAfterSeconds,
          providerMessage: `${def.name} is not responding; calls are paused for a moment.`,
        });
      }
      probe = gate.probe;
      secret = platform
        ? this.platformKey(def)
        : (ctx.credential ?? (await this.loadCredential(ctx.workspaceId, ctx.connectionId!, def)));
      const limiterId = platform
        ? 'platform'
        : (ctx.connectionId ?? `pending-${ctx.entityId ?? 'key'}`);
      await this.acquireSlot(def, limiterId, ctx.interactive === true);
      if (op.rpm !== undefined) {
        await this.acquireSlot(def, limiterId, ctx.interactive === true, op);
      }

      const policy = ctx.interactive ? INTERACTIVE_BACKOFF : DEFAULT_BACKOFF;
      const providerMax = ctx.interactive ? Math.min(2, def.maxAttempts) : def.maxAttempts;
      const maxAttempts = Math.max(1, Math.min(providerMax, op.maxAttempts ?? providerMax));
      const http = new ProviderHttp(this.transports.for(def.key), {
        provider: def.key,
        baseUrl: def.baseUrl,
        timeoutMs: ctx.interactive
          ? Math.min(def.timeoutMs, INTERACTIVE_TIMEOUT_MS)
          : def.timeoutMs,
        authHeaders: adapter.authHeaders(secret),
        ...(adapter.authQuery ? { authQuery: adapter.authQuery(secret) } : {}),
        errorMessage: (body) => adapter.errorMessage(body),
        ...(adapter.classifyFailure
          ? {
              classifyFailure: (status: number, body: unknown, retryAfter: string | null) =>
                adapter.classifyFailure!(status, body, retryAfter),
            }
          : {}),
        secrets: [secret],
      });
      for (;;) {
        attempts += 1;
        try {
          value = await op.run(adapter, http);
          failure = null;
          break;
        } catch (error) {
          failure = asProviderError(error, def.key);
          if (!isRetryable(failure.kind) || attempts >= maxAttempts) break;
          const wait = backoffDelay(attempts + 1, policy, failure.retryAfterSeconds);
          if (wait === null) break;
          await this.sleep(wait);
        }
      }
    } catch (error) {
      failure = asProviderError(error, def.key);
    }

    // Breaker: only outages count; any real answer from the provider proves it is up.
    if (failure && countsTowardBreaker(failure.kind)) {
      await this.breaker.failure(def.key, probe);
    } else if (attempts > 0) {
      await this.breaker.success(def.key);
    }

    const latencyMs = Date.now() - started;
    const succeeded = failure === null && value !== undefined;
    const units = succeeded && op.units ? op.units(value as T) : 0;
    const costMicros = succeeded && op.costMicros ? op.costMicros(value as T) : null;

    let dataSourceId: string | null = null;
    if (succeeded && ctx.provenance && op.yieldsData && units > 0) {
      dataSourceId = await this.provenance.record({
        ...ctx.provenance,
        workspaceId: ctx.workspaceId,
        provider: def.key,
        providerConnectionId: ctx.connectionId ?? null,
        actorUserId: ctx.actorUserId ?? null,
        backgroundJobId: ctx.backgroundJobId ?? null,
        costMicros,
        retrievedAt: new Date(),
      });
    }

    const outcome = outcomeOf(failure?.kind ?? null);
    const callId = await this.recorder
      .record({
        workspaceId: ctx.workspaceId,
        providerConnectionId: ctx.connectionId ?? null,
        provider: def.key,
        operation: op.name,
        status: outcome,
        httpStatus: failure?.httpStatus ?? (succeeded ? 200 : null),
        attempts,
        latencyMs,
        units,
        costMicros,
        actorUserId: ctx.actorUserId ?? null,
        entityType: ctx.entityType ?? null,
        entityId: ctx.entityId ?? null,
        backgroundJobId: ctx.backgroundJobId ?? null,
        dataSourceId,
        errorCode: failure ? errorCodeOf(failure.kind) : null,
      })
      .catch((error: unknown) => {
        // Metering must not turn a paid, successful provider call into a failure.
        this.logger.error(
          { provider: def.key, connectionId: ctx.connectionId, err: error },
          'provider.meter_failed',
        );
        return null;
      });

    if (ctx.connectionId) await this.updateHealth(ctx.workspaceId, ctx.connectionId, failure);

    const log = {
      provider: def.key,
      operation: op.name,
      workspaceId: ctx.workspaceId,
      connectionId: ctx.connectionId ?? null,
      outcome,
      attempts,
      latencyMs,
    };
    if (failure) {
      this.logger.warn(log, 'provider.call_failed');
      throw failure;
    }
    this.logger.info(log, 'provider.call');
    return { value: value as T, callId, dataSourceId, attempts };
  }

  /** The platform's own key (ADR-0050); missing in real mode = the provider is not set up. */
  private platformKey(def: ProviderDefinition): string {
    const key = this.platformCredentials.keyFor(def.key);
    if (!key) {
      throw new ProviderError('NOT_CONNECTED', {
        provider: def.key,
        providerMessage: `${def.name} is not set up on this server.`,
      });
    }
    return key;
  }

  private async loadCredential(
    workspaceId: string,
    connectionId: string,
    def: ProviderDefinition,
  ): Promise<string> {
    const db = createTenantClient(this.prisma, workspaceId);
    const row = await db.providerConnection.findFirst({
      where: { id: connectionId, workspaceId, provider: def.key, revokedAt: null },
      select: { credentialsEncrypted: true },
    });
    if (!row?.credentialsEncrypted) {
      throw new ProviderError('NOT_CONNECTED', {
        provider: def.key,
        providerMessage: `No ${def.name} key is connected.`,
      });
    }
    return this.vault.open(workspaceId, connectionId, row.credentialsEncrypted);
  }

  /** Our shared per-key limit (provider limits are per key, not per process). */
  private async acquireSlot(
    def: ProviderDefinition,
    id: string,
    interactive: boolean,
    op?: { name: string; rpm?: number },
  ): Promise<void> {
    const rule =
      op?.rpm !== undefined
        ? { scope: `prov:${def.key}:${op.name}`, limit: op.rpm, windowSeconds: 60 }
        : { scope: `prov:${def.key}`, limit: def.rpm, windowSeconds: 60 };
    const first = await this.limiter.hit(rule, id);
    if (first.allowed) return;
    const waitMs = first.retryAfterSeconds * 1000;
    if (!interactive && waitMs <= MAX_LIMITER_WAIT_MS) {
      await this.sleep(waitMs);
      if ((await this.limiter.hit(rule, id)).allowed) return;
    }
    throw new ProviderError('RATE_LIMITED', {
      provider: def.key,
      retryAfterSeconds: first.retryAfterSeconds,
      providerMessage: `Too many ${def.name} calls with this key. Try again shortly.`,
    });
  }

  /** Keeps the connection's health visible on the Channels page (PRD DISC-01 AC2). */
  private async updateHealth(
    workspaceId: string,
    connectionId: string,
    failure: ProviderError | null,
  ): Promise<void> {
    const db = createTenantClient(this.prisma, workspaceId);
    const now = new Date();
    const where = { id: connectionId, workspaceId, revokedAt: null };
    if (!failure) {
      await db.providerConnection.updateMany({ where, data: { lastUsedAt: now } });
      // A key that works again is healthy again.
      await db.providerConnection.updateMany({
        where: { ...where, status: 'ERROR', lastErrorCode: errorCodeOf('AUTH') },
        data: { status: 'ACTIVE', lastErrorCode: null, lastErrorMessage: null, lastErrorAt: null },
      });
      return;
    }
    if (failure.kind === 'CIRCUIT_OPEN' || failure.kind === 'NOT_CONNECTED') return;
    await db.providerConnection.updateMany({
      where,
      data: {
        ...(failure.kind === 'AUTH' ? { status: 'ERROR' as const } : {}),
        lastErrorCode: errorCodeOf(failure.kind),
        lastErrorMessage: failure.providerMessage,
        lastErrorAt: now,
      },
    });
  }
}

/** Anything thrown that is not a ProviderError is our own bug or a refused request: not retried. */
function asProviderError(error: unknown, provider: string): ProviderError {
  if (error instanceof ProviderError) return error;
  return new ProviderError('BAD_REQUEST', { provider, cause: error });
}
