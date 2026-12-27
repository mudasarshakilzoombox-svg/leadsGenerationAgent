import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { valkeyKey } from '../../../queue/jobs.js';
import { REDIS } from '../../../redis/redis.module.js';
import { type BreakerPolicy, breakerState, DEFAULT_BREAKER } from '../domain/index.js';

export interface BreakerDecision {
  allowed: boolean;
  /** This call is the single half-open probe. */
  probe: boolean;
  /** When refused: seconds until a probe may pass. */
  retryAfterSeconds: number;
}

/** Failures older than this stop counting, so an occasional error never adds up to an open. */
const FAILURE_WINDOW_MS = 10 * 60 * 1000;

/**
 * Circuit breaker per provider, shared by every api and worker process through Valkey
 * (INTEGRATIONS.md §1.2, ADR-0044). Keys: `<prefix>:cb:<provider>:{fails,open,probe}`.
 * - closed: calls pass; counted failures increment `fails`; success resets it.
 * - open: `open` exists (TTL = cool-down); calls are refused.
 * - half-open: `open` expired with `fails` still ≥ threshold; one caller wins `probe` (SET NX)
 *   and tries. Success closes the breaker; failure re-opens it.
 * Opening logs `provider.circuit_open` at warn level (the alert hook, ARCHITECTURE §12).
 */
@Injectable()
export class SharedCircuitBreaker {
  private readonly policy: BreakerPolicy;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
    @InjectPinoLogger(SharedCircuitBreaker.name) private readonly logger: PinoLogger,
  ) {
    this.policy = DEFAULT_BREAKER;
  }

  private key(provider: string, part: 'fails' | 'open' | 'probe'): string {
    return valkeyKey(this.env, 'cb', provider, part);
  }

  async allow(provider: string): Promise<BreakerDecision> {
    const [fails, openTtl] = await Promise.all([
      this.redis.get(this.key(provider, 'fails')),
      this.redis.pttl(this.key(provider, 'open')),
    ]);
    const state = breakerState(Number(fails ?? 0), openTtl, this.policy);
    if (state === 'closed') return { allowed: true, probe: false, retryAfterSeconds: 0 };
    if (state === 'open') {
      return { allowed: false, probe: false, retryAfterSeconds: Math.ceil(openTtl / 1000) };
    }
    const won = await this.redis.set(
      this.key(provider, 'probe'),
      '1',
      'PX',
      this.policy.probeMs,
      'NX',
    );
    return won === 'OK'
      ? { allowed: true, probe: true, retryAfterSeconds: 0 }
      : { allowed: false, probe: false, retryAfterSeconds: Math.ceil(this.policy.probeMs / 1000) };
  }

  async success(provider: string): Promise<void> {
    const fails = Number((await this.redis.get(this.key(provider, 'fails'))) ?? 0);
    if (fails === 0) return;
    await this.redis.del(this.key(provider, 'fails'), this.key(provider, 'probe'));
    if (fails >= this.policy.threshold) {
      this.logger.info({ provider }, 'provider.circuit_closed');
    }
  }

  /** Records a counted failure (UNAVAILABLE or TIMEOUT only; see countsTowardBreaker). */
  async failure(provider: string, probe: boolean): Promise<void> {
    const failsKey = this.key(provider, 'fails');
    const result = await this.redis
      .multi()
      .incr(failsKey)
      .pexpire(failsKey, FAILURE_WINDOW_MS)
      .exec();
    const fails = Number(result?.[0]?.[1] ?? 0);
    if (fails === this.policy.threshold || (probe && fails > this.policy.threshold)) {
      await this.redis
        .multi()
        .set(this.key(provider, 'open'), '1', 'PX', this.policy.openMs)
        .del(this.key(provider, 'probe'))
        .exec();
      this.logger.warn(
        { provider, failures: fails, openSeconds: this.policy.openMs / 1000 },
        'provider.circuit_open',
      );
    }
  }

  /** Current state, for health views and tests. */
  async state(provider: string): Promise<ReturnType<typeof breakerState>> {
    const [fails, openTtl] = await Promise.all([
      this.redis.get(this.key(provider, 'fails')),
      this.redis.pttl(this.key(provider, 'open')),
    ]);
    return breakerState(Number(fails ?? 0), openTtl, this.policy);
  }

  async reset(provider: string): Promise<void> {
    await this.redis.del(
      this.key(provider, 'fails'),
      this.key(provider, 'open'),
      this.key(provider, 'probe'),
    );
  }
}
