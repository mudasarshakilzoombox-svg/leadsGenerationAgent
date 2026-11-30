import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { APP_CONFIG } from '../../config/config.module.js';
import type { BaseServerEnv } from '../../config/env.js';
import { valkeyKey } from '../../queue/jobs.js';
import { REDIS } from '../../redis/redis.module.js';

const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

/**
 * Per-workspace fairness (06-background-jobs §8): at most one job of a queue runs per workspace
 * at a time, so one tenant cannot take every worker slot. A Valkey lease with a TTL (a crashed
 * worker frees it automatically); the same holder (job id) may re-acquire it on retry. Over the
 * cap, the processor delays the job without consuming an attempt.
 */
@Injectable()
export class Fairness {
  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
  ) {}

  private key(queue: string, workspaceId: string): string {
    return valkeyKey(this.env, 'fair', queue, workspaceId);
  }

  async acquire(
    queue: string,
    workspaceId: string,
    holder: string,
    leaseMs: number,
  ): Promise<boolean> {
    const key = this.key(queue, workspaceId);
    const set = await this.redis.set(key, holder, 'PX', leaseMs, 'NX');
    if (set === 'OK') return true;
    if ((await this.redis.get(key)) !== holder) return false;
    await this.redis.pexpire(key, leaseMs);
    return true;
  }

  async release(queue: string, workspaceId: string, holder: string): Promise<void> {
    await this.redis.eval(RELEASE, 1, this.key(queue, workspaceId), holder);
  }
}

/** Delay before retrying a job that found its workspace busy: 5–15 s with jitter (06 §8). */
export function fairnessDelayMs(): number {
  return 5_000 + Math.floor(Math.random() * 10_000);
}
