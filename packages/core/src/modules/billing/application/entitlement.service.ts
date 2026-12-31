import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import { valkeyKey } from '../../../queue/jobs.js';
import { REDIS } from '../../../redis/redis.module.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import {
  type CountedLimit,
  effectiveLimits,
  type EntitlementFacts,
  type Entitlements,
  type LimitRoom,
  nextExpiry,
  roomFor,
} from '../domain/index.js';

const TTL_SECONDS = 5 * 60;

type Reader = Pick<TenantTx, '$queryRaw'>;
type Tx = Pick<TenantTx, '$queryRaw' | '$executeRaw'>;

const MESSAGES: Record<CountedLimit, (limit: number) => string> = {
  seats: () => 'All seats on this plan are in use.',
  businessProfiles: (n) => `Your plan includes ${n} business profiles.`,
  mailboxes: (n) => `Your plan includes ${n} mailboxes.`,
  contactsStored: (n) => `Your plan includes ${n} stored contacts.`,
  activeCampaigns: (n) => `Your plan includes ${n} active campaigns.`,
};

/** QUOTA_EXCEEDED with the limit object the UI's LimitReachedPanel shows (PRD §9.1). */
export function limitReached(
  key: CountedLimit,
  used: number,
  limit: number,
  hint: string,
): DomainError {
  return new DomainError('QUOTA_EXCEEDED', `${MESSAGES[key](limit)} ${hint}`, {
    extensions: { limit: { key, used, limit } },
  });
}

/** One statement, so it also works inside a tenant transaction without a second connection. */
async function readFacts(db: Reader, workspaceId: string): Promise<EntitlementFacts> {
  const [row] = await db.$queryRaw<
    Array<{
      plan_key: string;
      extra_seats: number;
      extra_mailboxes: number;
      overrides: Array<{ key: string; value: string | null; expiresAt: string | null }>;
    }>
  >`
    SELECT w.plan_key,
      coalesce(s.extra_seats, 0)::int AS extra_seats,
      coalesce(s.extra_mailboxes, 0)::int AS extra_mailboxes,
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'key', e.key, 'value', e.value::text, 'expiresAt', e.expires_at))
        FROM entitlements e WHERE e.workspace_id = w.id AND e.source = 'OVERRIDE'
      ), '[]'::jsonb) AS overrides
    FROM workspaces w
    LEFT JOIN subscriptions s ON s.workspace_id = w.id
    WHERE w.id = ${workspaceId}::uuid`;
  if (!row) throw new DomainError('NOT_FOUND', 'Workspace not found.');
  return {
    planKey: row.plan_key,
    extraSeats: row.extra_seats,
    extraMailboxes: row.extra_mailboxes,
    overrides: row.overrides.map((o) => ({
      key: o.key,
      value: o.value === null ? null : Number(o.value),
      expiresAt: o.expiresAt === null ? null : new Date(o.expiresAt),
    })),
  };
}

/**
 * Every limit of a workspace, from one place (10-billing §3, ADR-0070). `get` is cached and only
 * for screens and warnings. Everything that allows or refuses something uses `fresh`, `room` or
 * `assertRoom`, which read the database, so an upgrade counts at once and a stale cache never
 * lets anyone past a limit.
 */
@Injectable()
export class EntitlementService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
    @InjectPinoLogger(EntitlementService.name) private readonly logger: PinoLogger,
  ) {}

  /** For screens and warnings: up to 5 minutes old. Without Valkey it reads the database. */
  async get(workspaceId: string): Promise<Entitlements> {
    const key = this.key(workspaceId);
    try {
      const hit = await this.redis.get(key);
      if (hit) return JSON.parse(hit) as Entitlements;
    } catch (err) {
      this.logger.warn({ workspaceId, err }, 'Entitlement cache not readable');
    }
    const now = new Date();
    const facts = await readFacts(this.prisma, workspaceId);
    const limits = effectiveLimits(facts, now);
    const expiry = nextExpiry(facts, now);
    const ttlMs = Math.min(
      TTL_SECONDS * 1000,
      expiry ? expiry.getTime() - now.getTime() : Infinity,
    );
    await this.redis
      .set(key, JSON.stringify(limits), 'PX', Math.max(1, ttlMs))
      .catch((err: unknown) =>
        this.logger.warn({ workspaceId, err }, 'Entitlement cache not writable'),
      );
    return limits;
  }

  /** The limits as the database has them now. */
  async fresh(workspaceId: string, db: Reader = this.prisma): Promise<Entitlements> {
    return effectiveLimits(await readFacts(db, workspaceId), new Date());
  }

  /** Call after a commit that changed the plan, its add-ons or a custom limit. */
  async invalidate(workspaceId: string): Promise<void> {
    await this.redis
      .del(this.key(workspaceId))
      .catch((err: unknown) =>
        this.logger.warn({ workspaceId, err }, 'Entitlement cache not cleared'),
      );
  }

  /**
   * The workspace's lock for one limit, until `tx` ends. `room` takes it by itself; call this
   * first when rows must also be read under it.
   */
  async lock(tx: Pick<Tx, '$executeRaw'>, workspaceId: string, key: CountedLimit): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`limit:${key}:${workspaceId}`}, 0))`;
  }

  /**
   * How many more fit, counted under the workspace's lock for this limit, which `tx` holds until
   * it ends: whatever the caller then adds cannot race another writer. The caller counts, because
   * the rows belong to its module.
   */
  async room(
    tx: Tx,
    workspaceId: string,
    key: CountedLimit,
    count: () => Promise<number>,
  ): Promise<LimitRoom> {
    await this.lock(tx, workspaceId, key);
    const limits = await this.fresh(workspaceId, tx);
    return roomFor(await count(), limits[key]);
  }

  /** `room`, refusing with QUOTA_EXCEEDED when one more does not fit. */
  async assertRoom(
    tx: Tx,
    workspaceId: string,
    key: CountedLimit,
    count: () => Promise<number>,
    hint: string,
  ): Promise<LimitRoom> {
    const room = await this.room(tx, workspaceId, key, count);
    if (room.left < 1) throw limitReached(key, room.used, room.limit ?? 0, hint);
    return room;
  }

  /** How many more fit right now, without the lock: only to decide whether to start work. */
  async roomNow(
    workspaceId: string,
    key: CountedLimit,
    count: () => Promise<number>,
  ): Promise<LimitRoom> {
    const limits = await this.fresh(workspaceId);
    return roomFor(await count(), limits[key]);
  }

  /** An early refusal before slow work. `assertRoom` decides again when the row is written. */
  async precheck(
    workspaceId: string,
    key: CountedLimit,
    count: () => Promise<number>,
    hint: string,
  ): Promise<void> {
    const room = await this.roomNow(workspaceId, key, count);
    if (room.left < 1) throw limitReached(key, room.used, room.limit ?? 0, hint);
  }

  private key(workspaceId: string): string {
    return valkeyKey(this.env, 'ws', workspaceId, 'entitlements');
  }
}
