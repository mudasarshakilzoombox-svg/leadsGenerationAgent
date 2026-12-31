import { Inject, Injectable } from '@nestjs/common';
import { QUEUE_NAMES, type SystemHealth } from '@lga/contracts';
import type { Redis } from 'ioredis';
import { PrismaService } from '../../../database/prisma.service.js';
import { databaseCheck, runCheck, valkeyCheck } from '../../../health/health.js';
import { QueueRegistry } from '../../../queue/queue.module.js';
import { REDIS } from '../../../redis/redis.module.js';

/** What is running, waiting and failing right now (PRD SA-06, ADR-0071). Counts only. */
@Injectable()
export class SystemHealthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueueRegistry,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  async read(now: Date = new Date()): Promise<SystemHealth> {
    const midnight = new Date(now.toISOString().slice(0, 10));
    const dayAgo = new Date(now.getTime() - 86_400_000);
    const [database, valkey, worker] = await Promise.all([
      runCheck(databaseCheck(this.prisma)),
      runCheck(valkeyCheck(this.redis)),
      runCheck(async () => {
        const n = await this.queues.get(QUEUE_NAMES.maintenance).getWorkersCount();
        if (n === 0) throw new Error('No worker is connected.');
      }),
    ]);
    const queues =
      valkey.status === 'pass'
        ? await Promise.all(Object.values(QUEUE_NAMES).map((name) => this.queue(name, now)))
        : [];
    const [providers, [ai], [webhooks]] = await Promise.all([
      this.prisma.$queryRaw<
        Array<{ provider: string; calls: number; errors: number; average_ms: number }>
      >`
        SELECT provider, count(*)::int AS calls,
          count(*) FILTER (WHERE error_code IS NOT NULL)::int AS errors,
          coalesce(round(avg(latency_ms)), 0)::int AS average_ms
        FROM provider_calls WHERE created_at >= ${dayAgo} GROUP BY provider ORDER BY provider`,
      this.prisma.$queryRaw<[{ runs: number; failed: number; cost: number }]>`
        SELECT count(*)::int AS runs,
          count(*) FILTER (WHERE status NOT IN ('SUCCESS', 'BATCHED'))::int AS failed,
          coalesce(sum(cost_micros), 0)::float8 / 1000000 AS cost
        FROM ai_runs WHERE created_at >= ${midnight}`,
      this.prisma.$queryRaw<[{ waiting: number; failed: number }]>`
        SELECT count(*) FILTER (WHERE status = 'RECEIVED')::int AS waiting,
          count(*) FILTER (WHERE status = 'FAILED')::int AS failed
        FROM webhook_events WHERE status IN ('RECEIVED', 'FAILED')`,
    ]);
    const check = (name: 'database' | 'valkey' | 'worker', r: typeof database) => ({
      name,
      ok: r.status === 'pass',
      detail: r.status === 'pass' ? null : (r.detail ?? null),
    });
    return {
      checkedAt: now.toISOString(),
      checks: [check('database', database), check('valkey', valkey), check('worker', worker)],
      queues,
      providers: providers.map((p) => ({
        provider: p.provider,
        calls: p.calls,
        errors: p.errors,
        errorRate: p.calls > 0 ? p.errors / p.calls : 0,
        averageMs: p.average_ms,
      })),
      ai: { runs: ai.runs, failed: ai.failed, costUsd: ai.cost },
      webhooks,
    };
  }

  private async queue(name: Parameters<QueueRegistry['get']>[0], now: Date) {
    const queue = this.queues.get(name);
    const [counts, oldest] = await Promise.all([
      queue.getJobCounts('waiting', 'prioritized', 'active', 'delayed', 'failed'),
      queue.getJobs(['waiting'], 0, 0, true),
    ]);
    const since = oldest[0]?.timestamp;
    return {
      name,
      waiting: (counts.waiting ?? 0) + (counts.prioritized ?? 0),
      active: counts.active ?? 0,
      delayed: counts.delayed ?? 0,
      failed: counts.failed ?? 0,
      oldestWaitingSeconds:
        since === undefined ? null : Math.max(0, Math.round((now.getTime() - since) / 1000)),
    };
  }
}
