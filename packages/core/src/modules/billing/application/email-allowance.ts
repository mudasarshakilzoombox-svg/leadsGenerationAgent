import { Injectable } from '@nestjs/common';
import { isPlanKey, PLANS } from '../../../platform/billing/plans.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import {
  checkEmailAllowance,
  type EmailAllowanceCheck,
  type EmailAllowanceLimits,
  type EmailAllowanceUsage,
  startOfUtcDay,
  usagePeriod,
} from '../domain/index.js';

type Tx = Pick<TenantTx, 'usageLedger' | 'entitlement' | '$executeRaw'>;

const LIMIT_KEYS = ['emailsPerMonth', 'emailsTotal', 'emailsPerDay'] as const;

/**
 * The monthly email allowance and the trial limits (SendPolicy SP-11/SP-12, 10-billing §3,
 * ADR-0060), kept in `usage_records` as EMAIL_SENT rows: reserve before the provider call, settle
 * once sent, release when it was not. Everything runs in the caller's transaction under a
 * per-workspace advisory lock, so concurrent send workers never pass a limit. Plan values come
 * from plans.ts, with Super Admin OVERRIDE entitlements on top (null = unlimited).
 */
@Injectable()
export class EmailAllowance {
  async limits(
    tx: Tx,
    workspaceId: string,
    planKey: string,
    now: Date,
  ): Promise<EmailAllowanceLimits> {
    const plan = isPlanKey(planKey) ? PLANS[planKey] : PLANS.trial;
    const overrides = await tx.entitlement.findMany({
      where: {
        workspaceId,
        source: 'OVERRIDE',
        key: { in: [...LIMIT_KEYS] },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      select: { key: true, value: true },
    });
    const pick = (key: (typeof LIMIT_KEYS)[number]): number | null => {
      const override = overrides.find((o) => o.key === key);
      if (override) return override.value === null ? null : Number(override.value);
      return plan.limits[key];
    };
    return {
      perMonth: pick('emailsPerMonth'),
      total: pick('emailsTotal'),
      perDay: pick('emailsPerDay'),
    };
  }

  async usage(tx: Tx, workspaceId: string, now: Date): Promise<EmailAllowanceUsage> {
    const live = {
      workspaceId,
      metric: 'EMAIL_SENT' as const,
      status: { in: ['RESERVED' as const, 'SETTLED' as const] },
    };
    const [month, total, today] = await Promise.all([
      tx.usageLedger.aggregate({
        where: { ...live, period: usagePeriod(now) },
        _sum: { quantity: true },
      }),
      tx.usageLedger.aggregate({ where: live, _sum: { quantity: true } }),
      tx.usageLedger.aggregate({
        where: { ...live, createdAt: { gte: startOfUtcDay(now) } },
        _sum: { quantity: true },
      }),
    ]);
    const n = (v: { _sum: { quantity: bigint | null } }) => Number(v._sum.quantity ?? 0n);
    return { month: n(month), total: n(total), today: n(today) };
  }

  /** Whether one more email fits right now (the scheduler and the resume reconciler). */
  async check(
    tx: Tx,
    workspaceId: string,
    planKey: string,
    now: Date,
  ): Promise<EmailAllowanceCheck> {
    const [limits, usage] = await Promise.all([
      this.limits(tx, workspaceId, planKey, now),
      this.usage(tx, workspaceId, now),
    ]);
    return checkEmailAllowance(limits, usage);
  }

  /**
   * Reserves one email for a message (key `email_{messageId}`). A replay of the same key is a
   * success without a second row. Takes the workspace's allowance lock for the rest of `tx`.
   */
  async reserve(
    tx: Tx,
    input: { workspaceId: string; planKey: string; key: string; messageId: string; now: Date },
  ): Promise<EmailAllowanceCheck> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`limit:emails:${input.workspaceId}`}, 0))`;
    const existing = await tx.usageLedger.findUnique({
      where: { idempotencyKey: input.key },
      select: { metric: true, status: true },
    });
    if (existing) {
      if (existing.metric !== 'EMAIL_SENT')
        throw new Error('Idempotency key used by another metric');
      return { ok: true };
    }
    const check = await this.check(tx, input.workspaceId, input.planKey, input.now);
    if (!check.ok) return check;
    await tx.usageLedger.create({
      data: {
        workspaceId: input.workspaceId,
        metric: 'EMAIL_SENT',
        action: 'EMAIL_SENT',
        quantity: 1n,
        status: 'RESERVED',
        period: usagePeriod(input.now),
        referenceType: 'message',
        referenceId: input.messageId,
        idempotencyKey: input.key,
      },
    });
    return { ok: true };
  }

  async settle(tx: Tx, workspaceId: string, key: string): Promise<void> {
    await tx.usageLedger.updateMany({
      where: { workspaceId, idempotencyKey: key, metric: 'EMAIL_SENT', status: 'RESERVED' },
      data: { status: 'SETTLED' },
    });
  }

  async release(tx: Tx, workspaceId: string, key: string, reason: string): Promise<void> {
    await tx.usageLedger.updateMany({
      where: { workspaceId, idempotencyKey: key, metric: 'EMAIL_SENT', status: 'RESERVED' },
      data: { status: 'RELEASED', releaseReason: reason.slice(0, 64) },
    });
  }
}

/** The allowance key of one message (one attempt). */
export function emailAllowanceKey(messageId: string): string {
  return `email_${messageId}`;
}
