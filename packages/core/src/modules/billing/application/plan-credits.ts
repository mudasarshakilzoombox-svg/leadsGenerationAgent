import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import {
  CREDIT_PACK_VALIDITY_MONTHS,
  CREDIT_PACKS,
  type PackKey,
  type PaidPlanKey,
  type PlanChoice,
} from '@lga/contracts';
import { MILLICREDITS_PER_CREDIT, PLANS } from '../../../platform/billing/plans.js';
import { AuditService } from '../../audit/index.js';
import type { PaymentInvoice } from '../../integrations/index.js';
import {
  addMonths,
  type CreditWindow,
  creditWindow,
  type PriceMap,
  proratedCredits,
  RENEWAL_OVERLAP_MS,
  windowRef,
} from '../domain/index.js';
import type { BillingTx } from './billing-ports.js';

/** The invoice that paid the running period of a plan. */
export interface PaidPeriod {
  invoice: PaymentInvoice;
  planKey: PaidPlanKey;
  interval: PlanChoice['interval'];
  start: Date;
  end: Date;
}

/** The newest paid invoice with a full (not prorated) plan line. */
export function paidPeriod(
  invoices: readonly PaymentInvoice[],
  prices: PriceMap,
): PaidPeriod | null {
  let best: PaidPeriod | null = null;
  for (const invoice of invoices) {
    if (invoice.status !== 'PAID') continue;
    for (const line of invoice.lines) {
      const item = prices.itemOf(line.priceId);
      if (line.proration || item?.type !== 'PLAN') continue;
      if (best && best.start >= line.start) continue;
      const { planKey, interval } = item;
      best = { invoice, planKey, interval, start: line.start, end: line.end };
    }
  }
  return best;
}

/** Paid upgrades inside a credit month: which plan it was, which it became, and when. */
function upgrades(invoices: readonly PaymentInvoice[], prices: PriceMap, window: CreditWindow) {
  return invoices
    .flatMap((invoice) => {
      if (invoice.status !== 'PAID') return [];
      const plans = invoice.lines.flatMap((l) => {
        const item = prices.itemOf(l.priceId);
        return l.proration && item?.type === 'PLAN' ? [{ ...l, planKey: item.planKey }] : [];
      });
      const from = plans.find((l) => l.amountMinor < 0);
      const to = plans.find((l) => l.amountMinor > 0);
      if (!from || !to || to.start < window.start || to.start >= window.end) return [];
      return [{ invoice, from: from.planKey, to: to.planKey, at: to.start }];
    })
    .sort((a, b) => a.at.getTime() - b.at.getTime());
}

const monthly = (plan: PaidPlanKey) => PLANS[plan].limits.monthlyCredits;

/**
 * Credit grants of paid plans and packs (BIL-03, BIL-04, ADR-0069). Each is tied to the payment
 * that made it (`external_ref`), so the same payment never grants twice. Callers hold
 * `lockBilling`.
 */
@Injectable()
export class PlanCredits {
  constructor(
    private readonly audit: AuditService,
    @InjectPinoLogger(PlanCredits.name) private readonly logger: PinoLogger,
  ) {}

  /** This month's plan credits and the difference of upgrades, from paid invoices only. */
  async grantPlan(
    tx: BillingTx,
    workspaceId: string,
    period: PaidPeriod,
    invoices: readonly PaymentInvoice[],
    current: PlanChoice,
    prices: PriceMap,
    now: Date,
  ): Promise<void> {
    const window = creditWindow(period, now);
    if (!window) return;
    const newer = await tx.creditGrant.findFirst({
      where: { workspaceId, source: 'PLAN', periodStart: { gt: window.start } },
      select: { id: true },
    });
    if (newer) return;
    const changes = upgrades(invoices, prices, window);
    // The plan the month began with: later upgrades add their difference below.
    const plan = changes[0]?.from ?? (window.index === 0 ? period.planKey : current.planKey);
    const expiresAt = new Date(window.end.getTime() + RENEWAL_OVERLAP_MS);
    const added = await this.grant(tx, {
      workspaceId,
      source: 'PLAN',
      credits: monthly(plan),
      periodStart: window.start,
      expiresAt,
      externalRef: windowRef(period.invoice.id, window.index),
      reason: `plan:${plan}`,
    });
    if (added) {
      // Included credits do not roll over (PRD §8.4): the new month ends the last one.
      await tx.creditGrant.updateMany({
        where: {
          workspaceId,
          source: 'PLAN',
          periodStart: { lt: window.start },
          expiresAt: { gt: now },
        },
        data: { expiresAt: now },
      });
    }
    for (const c of changes) {
      const credits = proratedCredits(monthly(c.from), monthly(c.to), window, c.at);
      if (credits === 0) continue;
      await this.grant(tx, {
        workspaceId,
        source: 'PLAN',
        credits,
        periodStart: window.start,
        expiresAt,
        externalRef: c.invoice.id,
        reason: `upgrade:${c.to}`,
      });
    }
  }

  /** False when this payment's credits were added before. */
  grantPack(
    tx: BillingTx,
    workspaceId: string,
    packKey: PackKey,
    paymentRef: string,
    now: Date,
  ): Promise<boolean> {
    return this.grant(tx, {
      workspaceId,
      source: 'PACK',
      credits: CREDIT_PACKS[packKey].credits,
      periodStart: now,
      expiresAt: addMonths(now, CREDIT_PACK_VALIDITY_MONTHS),
      externalRef: paymentRef,
      reason: `pack:${packKey}`,
    });
  }

  /** A refunded pack loses what is left of it; used credits stay used. */
  async revokePack(tx: BillingTx, workspaceId: string, paymentRef: string): Promise<void> {
    const grant = await tx.creditGrant.findFirst({
      where: { workspaceId, source: 'PACK', externalRef: paymentRef },
      select: { id: true, remainingMillicredits: true },
    });
    if (!grant) return;
    await tx.creditGrant.updateMany({
      where: { id: grant.id, workspaceId },
      data: { remainingMillicredits: 0n, expiresAt: new Date() },
    });
    await this.audit.record(
      {
        action: 'credits.revoked',
        workspaceId,
        targetType: 'credit_grant',
        targetId: grant.id,
        metadata: { reason: 'refund', millicredits: Number(grant.remainingMillicredits) },
      },
      {},
      tx,
    );
  }

  private async grant(
    tx: BillingTx,
    g: {
      workspaceId: string;
      source: 'PLAN' | 'PACK';
      credits: number;
      periodStart: Date;
      expiresAt: Date;
      externalRef: string;
      reason: string;
    },
  ): Promise<boolean> {
    const { workspaceId, source, externalRef } = g;
    // `lockBilling` makes check-then-insert safe; the partial unique index backs it up.
    const before = await tx.creditGrant.findFirst({
      where: { source, externalRef },
      select: { id: true },
    });
    if (before) return false;
    const millicredits = BigInt(g.credits) * BigInt(MILLICREDITS_PER_CREDIT);
    const row = await tx.creditGrant.create({
      data: {
        workspaceId,
        source,
        grantedMillicredits: millicredits,
        remainingMillicredits: millicredits,
        periodStart: g.periodStart,
        expiresAt: g.expiresAt,
        externalRef,
        reason: g.reason,
      },
      select: { id: true },
    });
    await this.audit.record(
      {
        action: 'credits.granted',
        workspaceId,
        targetType: 'credit_grant',
        targetId: row.id,
        metadata: { source, millicredits: Number(millicredits) },
      },
      {},
      tx,
    );
    this.logger.info(
      { workspaceId, grantId: row.id, source, millicredits: Number(millicredits) },
      'credits.granted',
    );
    return true;
  }
}
