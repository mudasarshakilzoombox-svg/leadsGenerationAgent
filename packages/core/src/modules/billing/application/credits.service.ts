import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { CREDIT_COSTS_MILLI, type CreditAction, PLANS } from '../../../platform/billing/plans.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import { AuditService } from '../../audit/index.js';
import {
  allocate,
  type CreditLevel,
  creditLevel,
  type GrantSource,
  orderGrants,
  paymentBlocks,
  toCredits,
} from '../domain/index.js';

/**
 * Credit ledger (PRD §8.4, BIL-03, 10-billing §5, ADR-0018, ADR-0046): every credit-consuming
 * action reserves before the work, then settles on success or releases on failure.
 *
 * - Reserve, settle and release take a per-workspace advisory lock, so concurrent workers never
 *   overspend. Available = unexpired grant remainder - open reservations.
 * - Idempotency keys are deterministic per unit of work: a replay never charges twice.
 * - Settle debits grants in spend order (included credits first, then packs; soonest expiry first).
 * - Essential operations (reply sync, classification, unsubscribe, bounces) never call this.
 * - Logs carry ids and amounts only.
 */

/** Workspace statuses that may spend credits (10-billing §4); PAST_DUE only during its grace. */
const SPENDABLE_STATUSES = new Set(['TRIALING', 'ACTIVE', 'PAST_DUE']);

export type ReleaseReason = 'FAILED' | 'CANCELLED' | 'NOT_STARTED' | 'RECONCILER_TIMEOUT';

export interface CreditReservationRequest {
  workspaceId: string;
  action: CreditAction;
  /** Units of the action (e.g. emails to verify). The price comes from CREDIT_COSTS_MILLI. */
  quantity?: number;
  /** Deterministic per unit of work, e.g. `website-analysis_<analysisId>` (10-billing §5.1). */
  idempotencyKey: string;
  actorUserId?: string | null;
  reference?: { type: string; id: string };
}

export type CreditReservationResult =
  | { ok: true; reservationId: string; millicredits: bigint; replayed: boolean }
  | {
      ok: false;
      reason: 'INSUFFICIENT' | 'SPENDING_BLOCKED';
      requiredMillicredits: bigint;
      availableMillicredits: bigint;
    };

export interface CreditGrantView {
  id: string;
  source: GrantSource;
  grantedMillicredits: bigint;
  remainingMillicredits: bigint;
  expiresAt: Date;
  createdAt: Date;
}

export interface CreditBalance {
  availableMillicredits: bigint;
  reservedMillicredits: bigint;
  /** Granted in the unexpired grants. */
  grantedMillicredits: bigint;
  usedPercent: number;
  level: CreditLevel;
  /** Unexpired grants in spend order. */
  grants: CreditGrantView[];
}

export interface CreditHistoryEntry {
  id: string;
  action: string | null;
  millicredits: bigint;
  status: 'RESERVED' | 'SETTLED' | 'RELEASED';
  releaseReason: string | null;
  referenceType: string | null;
  referenceId: string | null;
  createdAt: Date;
}

/** Structural client for the trial grant: the workspace-creation transaction. */
type GrantClient = Pick<Prisma.TransactionClient, 'creditGrant' | 'auditLog'>;
type LedgerTx = Parameters<Parameters<ReturnType<typeof createTenantClient>['$transaction']>[0]>[0];

/** Ledger transactions are short; bursts of reservations wait their turn on the lock. */
const LEDGER_TX_OPTIONS = { maxWait: 15_000, timeout: 15_000 } as const;

/** Reservation ids are uuids; stub-era ids (`stub_…`, ADR-0041) are unknown to the ledger. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const period = (now: Date) => now.toISOString().slice(0, 7);

@Injectable()
export class CreditsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @InjectPinoLogger(CreditsService.name) private readonly logger: PinoLogger,
  ) {}

  /** Price of an action in millicredits (PRD §8.4). */
  static cost(action: CreditAction, quantity = 1): bigint {
    if (!Number.isInteger(quantity) || quantity < 1) throw new Error('Quantity must be >= 1');
    return BigInt(CREDIT_COSTS_MILLI[action]) * BigInt(quantity);
  }

  async reserve(request: CreditReservationRequest): Promise<CreditReservationResult> {
    const amount = CreditsService.cost(request.action, request.quantity ?? 1);
    const { workspaceId } = request;
    const result = await this.locked(workspaceId, async (tx) => {
      const existing = await tx.usageLedger.findUnique({
        where: { idempotencyKey: request.idempotencyKey },
        select: { id: true, metric: true, status: true, quantity: true },
      });
      if (existing && existing.metric !== 'CREDITS')
        throw new Error('Idempotency key already used by another metric');
      // A replay of a held or charged reservation returns it: never a second charge.
      if (existing && existing.status !== 'RELEASED')
        return {
          ok: true as const,
          reservationId: existing.id,
          millicredits: existing.quantity,
          replayed: true,
        };

      const { available } = await this.totals(tx);
      const ws = await this.workspaceStatus(tx, workspaceId);
      // SA-02: a suspended workspace cannot spend credits (ADR-0062).
      if (
        !ws ||
        !SPENDABLE_STATUSES.has(ws.status) ||
        paymentBlocks(ws.status, ws.grace_ends_at, new Date()) ||
        ws.standing === 'SUSPENDED'
      )
        return {
          ok: false as const,
          reason: 'SPENDING_BLOCKED' as const,
          requiredMillicredits: amount,
          availableMillicredits: available,
        };
      if (available < amount)
        return {
          ok: false as const,
          reason: 'INSUFFICIENT' as const,
          requiredMillicredits: amount,
          availableMillicredits: available,
        };

      const now = new Date();
      const data = {
        metric: 'CREDITS' as const,
        action: request.action,
        quantity: amount,
        status: 'RESERVED' as const,
        period: period(now),
        referenceType: request.reference?.type ?? null,
        referenceId: request.reference?.id ?? null,
        actorUserId: request.actorUserId ?? null,
        releaseReason: null,
        grantDebits: undefined,
      };
      // A released reservation is re-opened under the same key (a retry of the same work).
      const row = existing
        ? await tx.usageLedger.update({ where: { id: existing.id }, data, select: { id: true } })
        : await tx.usageLedger.create({
            data: { ...data, workspaceId, idempotencyKey: request.idempotencyKey },
            select: { id: true },
          });
      return { ok: true as const, reservationId: row.id, millicredits: amount, replayed: false };
    });

    if (result.ok && !result.replayed)
      this.logger.info(
        {
          workspaceId,
          reservationId: result.reservationId,
          action: request.action,
          millicredits: Number(amount),
        },
        'credits.reserved',
      );
    if (!result.ok)
      this.logger.info(
        { workspaceId, action: request.action, reason: result.reason },
        'credits.reserve_refused',
      );
    return result;
  }

  /** Charges a held reservation (optionally less than held). Settled or released rows: no-op. */
  async settle(
    workspaceId: string,
    reservationId: string,
    options: { actualMillicredits?: bigint } = {},
  ): Promise<void> {
    const now = new Date();
    const outcome = await this.locked(workspaceId, async (tx) => {
      if (!UUID.test(reservationId)) return 'unknown' as const;
      const row = await tx.usageLedger.findUnique({
        where: { id: reservationId },
        select: { id: true, metric: true, status: true, quantity: true },
      });
      if (!row || row.metric !== 'CREDITS') return 'unknown' as const;
      if (row.status === 'SETTLED') return 'already' as const;
      // Released (e.g. by the stale reconciler) before the work finished: the customer is not
      // charged after the fact.
      if (row.status === 'RELEASED') return 'released' as const;

      const actual = options.actualMillicredits ?? row.quantity;
      if (actual < 0n || actual > row.quantity)
        throw new Error('A settlement must be between 0 and the reserved amount');
      const grants = await tx.creditGrant.findMany({
        where: { expiresAt: { gt: now }, remainingMillicredits: { gt: 0n } },
        select: {
          id: true,
          source: true,
          remainingMillicredits: true,
          expiresAt: true,
          createdAt: true,
        },
      });
      const { debits, shortfall } = allocate(grants, actual, now);
      for (const debit of debits) {
        await tx.creditGrant.update({
          where: { id: debit.grantId },
          data: { remainingMillicredits: { decrement: debit.millicredits } },
        });
      }
      await tx.usageLedger.update({
        where: { id: row.id },
        data: {
          status: 'SETTLED',
          quantity: actual,
          grantDebits: debits.map((d) => ({
            grantId: d.grantId,
            millicredits: d.millicredits.toString(),
          })),
          shortfallMillicredits: shortfall,
        },
      });
      return { actual, shortfall };
    });

    if (outcome === 'unknown' || outcome === 'released')
      this.logger.warn({ workspaceId, reservationId, outcome }, 'credits.settle_skipped');
    else if (outcome !== 'already') {
      if (outcome.shortfall > 0n)
        this.logger.warn(
          { workspaceId, reservationId, shortfallMillicredits: Number(outcome.shortfall) },
          'credits.settle_shortfall',
        );
      this.logger.info(
        { workspaceId, reservationId, millicredits: Number(outcome.actual) },
        'credits.settled',
      );
    }
  }

  /** Gives a held reservation back. Settled rows are never refunded here. */
  async release(
    workspaceId: string,
    reservationId: string,
    reason: ReleaseReason = 'FAILED',
  ): Promise<void> {
    const outcome = await this.locked(workspaceId, async (tx) => {
      if (!UUID.test(reservationId)) return 'unknown';
      const row = await tx.usageLedger.findUnique({
        where: { id: reservationId },
        select: { id: true, metric: true, status: true },
      });
      if (!row || row.metric !== 'CREDITS') return 'unknown';
      if (row.status !== 'RESERVED') return row.status;
      await tx.usageLedger.update({
        where: { id: row.id },
        data: { status: 'RELEASED', releaseReason: reason },
      });
      return 'released';
    });
    if (outcome === 'released')
      this.logger.info({ workspaceId, reservationId, reason }, 'credits.released');
    else if (outcome !== 'RELEASED')
      this.logger.warn({ workspaceId, reservationId, outcome }, 'credits.release_skipped');
  }

  /**
   * The trial grant (PRD §8.2: 150 credits until the trial ends). Runs inside the workspace
   * creation transaction, or from the backfill reconciler; one per workspace (partial unique).
   */
  async grantTrial(
    client: GrantClient,
    workspaceId: string,
    expiresAt: Date,
    actorUserId: string | null = null,
  ): Promise<void> {
    const millicredits = BigInt(PLANS.trial.limits.trialCredits) * 1_000n;
    const grant = await client.creditGrant.create({
      data: {
        workspaceId,
        source: 'TRIAL',
        grantedMillicredits: millicredits,
        remainingMillicredits: millicredits,
        periodStart: new Date(),
        expiresAt,
        reason: 'trial',
      },
      select: { id: true },
    });
    await this.audit.record(
      {
        action: 'credits.granted',
        workspaceId,
        actorUserId,
        targetType: 'credit_grant',
        targetId: grant.id,
        metadata: { source: 'TRIAL', millicredits: Number(millicredits) },
      },
      {},
      client,
    );
  }

  /** Balance for the UI and read models. Spend decisions use the locked path in `reserve`. */
  async balance(workspaceId: string, now: Date = new Date()): Promise<CreditBalance> {
    const db = createTenantClient(this.prisma, workspaceId);
    const [grants, reserved] = await Promise.all([
      db.creditGrant.findMany({
        where: { expiresAt: { gt: now } },
        select: {
          id: true,
          source: true,
          grantedMillicredits: true,
          remainingMillicredits: true,
          expiresAt: true,
          createdAt: true,
        },
      }),
      db.usageLedger.aggregate({
        where: { metric: 'CREDITS', status: 'RESERVED' },
        _sum: { quantity: true },
      }),
    ]);
    const remaining = grants.reduce((n, g) => n + g.remainingMillicredits, 0n);
    const granted = grants.reduce((n, g) => n + g.grantedMillicredits, 0n);
    const held = reserved._sum.quantity ?? 0n;
    const available = remaining > held ? remaining - held : 0n;
    return {
      availableMillicredits: available,
      reservedMillicredits: held,
      grantedMillicredits: granted,
      ...creditLevel({ availableMillicredits: available, grantedMillicredits: granted }),
      grants: orderGrants(grants),
    };
  }

  /** Credit ledger entries, newest first (uuidv7 ids are time-ordered). */
  async history(
    workspaceId: string,
    page: { cursor?: string | undefined; limit: number },
  ): Promise<{ entries: CreditHistoryEntry[]; nextCursor: string | null }> {
    const db = createTenantClient(this.prisma, workspaceId);
    const rows = await db.usageLedger.findMany({
      where: { metric: 'CREDITS', ...(page.cursor ? { id: { lt: page.cursor } } : {}) },
      orderBy: { id: 'desc' },
      take: page.limit + 1,
      select: {
        id: true,
        action: true,
        quantity: true,
        status: true,
        releaseReason: true,
        referenceType: true,
        referenceId: true,
        createdAt: true,
      },
    });
    const entries = rows.slice(0, page.limit).map((r) => ({
      id: r.id,
      action: r.action,
      millicredits: r.quantity,
      status: r.status,
      releaseReason: r.releaseReason,
      referenceType: r.referenceType,
      referenceId: r.referenceId,
      createdAt: r.createdAt,
    }));
    return {
      entries,
      nextCursor: rows.length > page.limit ? (entries.at(-1)?.id ?? null) : null,
    };
  }

  // ---------------------------------------------------------------- internals

  /** One transaction per ledger operation, serialised per workspace (10-billing §5.1). */
  private locked<T>(workspaceId: string, fn: (tx: LedgerTx) => Promise<T>): Promise<T> {
    const db = createTenantClient(this.prisma, workspaceId);
    return db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`credits:${workspaceId}`}, 0))`;
        return fn(tx);
      },
      // Bursts queue on the lock: wait for a pooled connection longer than Prisma's 2 s default.
      LEDGER_TX_OPTIONS,
    );
  }

  private async totals(tx: LedgerTx): Promise<{ available: bigint }> {
    // Sequential: one interactive transaction runs on one connection.
    const grants = await tx.creditGrant.aggregate({
      where: { expiresAt: { gt: new Date() } },
      _sum: { remainingMillicredits: true },
    });
    const reserved = await tx.usageLedger.aggregate({
      where: { metric: 'CREDITS', status: 'RESERVED' },
      _sum: { quantity: true },
    });
    const remaining = grants._sum.remainingMillicredits ?? 0n;
    const held = reserved._sum.quantity ?? 0n;
    return { available: remaining > held ? remaining - held : 0n };
  }

  /** Workspace status, standing and grace period, read in the ledger transaction. */
  private async workspaceStatus(
    tx: LedgerTx,
    workspaceId: string,
  ): Promise<{ status: string; standing: string; grace_ends_at: Date | null } | null> {
    const rows = await tx.$queryRaw<
      Array<{ status: string; standing: string; grace_ends_at: Date | null }>
    >`SELECT w.status::text AS status, w.sending_standing::text AS standing,
        s.grace_period_ends_at AS grace_ends_at
      FROM workspaces w LEFT JOIN subscriptions s ON s.workspace_id = w.id
      WHERE w.id = ${workspaceId}::uuid`;
    return rows[0] ?? null;
  }
}

/**
 * The API error for a refused reservation: 402 CREDITS_INSUFFICIENT with `{required, available}`
 * for the UI's limit-reached state, or 403 WORKSPACE_RESTRICTED when the workspace may not spend.
 */
export function creditRefusalError(
  result: Extract<CreditReservationResult, { ok: false }>,
  what: string,
): DomainError {
  const required = toCredits(result.requiredMillicredits);
  const available = toCredits(result.availableMillicredits);
  if (result.reason === 'SPENDING_BLOCKED')
    return new DomainError(
      'WORKSPACE_RESTRICTED',
      'Credit spending is paused for this workspace. Check its plan on the Billing page.',
      { extensions: { required, available } },
    );
  return new DomainError(
    'CREDITS_INSUFFICIENT',
    `${what} uses ${required.toLocaleString('en-US')} credits and ${available.toLocaleString('en-US')} are available.`,
    { extensions: { required, available } },
  );
}
