import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../config/config.module.js';
import type { BaseServerEnv } from '../../config/env.js';
import { valkeyKey } from '../../queue/jobs.js';
import { REDIS } from '../../redis/redis.module.js';

const TTL_SECONDS = 60;

/**
 * Report figures for 60 seconds, per workspace, report and parameters (11-analytics §5). Never
 * for "needs attention" or anything about the reader. Without Valkey the figures are computed.
 */
@Injectable()
export class AnalyticsCache {
  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
    @InjectPinoLogger(AnalyticsCache.name) private readonly logger: PinoLogger,
  ) {}

  async remember<T>(
    workspaceId: string,
    report: string,
    params: Readonly<Record<string, string | undefined>>,
    compute: () => Promise<T>,
  ): Promise<T> {
    const hash = createHash('sha256')
      .update(JSON.stringify(Object.entries(params).sort(([a], [b]) => (a < b ? -1 : 1))))
      .digest('hex')
      .slice(0, 32);
    const key = valkeyKey(this.env, 'ws', workspaceId, 'analytics', report, hash);
    try {
      const hit = await this.redis.get(key);
      if (hit) return JSON.parse(hit) as T;
    } catch (err) {
      this.logger.warn({ workspaceId, report, err }, 'Analytics cache not readable');
    }
    const value = await compute();
    await this.redis
      .set(key, JSON.stringify(value), 'EX', TTL_SECONDS)
      .catch((err: unknown) =>
        this.logger.warn({ workspaceId, report, err }, 'Analytics cache not writable'),
      );
    return value;
  }
}
