import { Inject, Injectable } from '@nestjs/common';
import { type PackKey, PAID_PLAN_KEYS, type PaidPlanKey } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import type { BillingCheckout, Subscription } from '../../../generated/prisma/client.js';
import { AuditService } from '../../audit/index.js';
import type {
  PaymentCheckout,
  PaymentInvoice,
  PaymentSubscription,
} from '../../integrations/index.js';
import {
  type BillingEvent,
  decideSubscription,
  type StoredSubscription,
  type SubscriptionDecision,
} from '../domain/index.js';
import { BillingNotices } from './billing-notices.js';
import {
  BILLING_TX_OPTIONS,
  type BillingTx,
  lockBilling,
  WORKSPACE_BILLING_STORE,
  type WorkspaceBillingStore,
} from './billing-ports.js';
import { Payments } from './payments.js';
import { EntitlementService } from './entitlement.service.js';
import { type PaidPeriod, paidPeriod, PlanCredits } from './plan-credits.js';

/** Something that must not change anything and needs a person: logged as an error. */
export class BillingMismatchError extends Error {
  constructor(readonly code: 'WRONG_WORKSPACE' | 'UNKNOWN_PRICE') {
    super(`Billing mismatch: ${code}`);
    this.name = 'BillingMismatchError';
  }
}

export type SyncOutcome = 'applied' | 'ignored' | 'duplicate' | 'superseded';

const isPaidPlan = (key: string): key is PaidPlanKey =>
  (PAID_PLAN_KEYS as readonly string[]).includes(key);

export function storedChoice(s: Subscription): StoredSubscription | null {
  if (!isPaidPlan(s.planKey)) return null;
  return {
    externalId: s.externalSubscriptionId,
    status: s.status,
    gracePeriodEndsAt: s.gracePeriodEndsAt,
    planKey: s.planKey,
    interval: s.billingInterval,
    extraSeats: s.extraSeats,
    extraMailboxes: s.extraMailboxes,
  };
}

/**
 * Brings a workspace's plan, access and credits in line with what the payment provider answers
 * (BIL-01, BIL-05, BIL-06, ADR-0069). Webhooks, the return page, plan changes and the nightly
 * comparison all end here, so repeated, late and unordered events give the same result.
 */
@Injectable()
export class SubscriptionSync {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: Payments,
    private readonly credits: PlanCredits,
    private readonly entitlements: EntitlementService,
    private readonly audit: AuditService,
    private readonly notices: BillingNotices,
    @Inject(WORKSPACE_BILLING_STORE) private readonly workspaces: WorkspaceBillingStore,
    @InjectPinoLogger(SubscriptionSync.name) private readonly logger: PinoLogger,
  ) {}

  async subscription(
    workspaceId: string,
    subscriptionId: string,
    now: Date = new Date(),
  ): Promise<SyncOutcome> {
    const { prices } = this.payments;
    const askedAt = new Date();
    const ctx = { workspaceId };
    const sub = await this.payments.call(ctx, 'subscription.get', (p, http) =>
      p.getSubscription(http, subscriptionId),
    );
    await this.assertOurs(workspaceId, sub.ref.workspaceId, sub.ref.checkoutId, sub.id);
    let choice;
    try {
      choice = prices.choiceOf(sub.items);
    } catch {
      throw this.mismatch('UNKNOWN_PRICE', workspaceId, sub.id);
    }
    const invoices = await this.payments.call(ctx, 'invoice.list', (p, http) =>
      p.paidInvoices(http, sub.id),
    );
    let period = paidPeriod(invoices, prices);
    if (!period) {
      // Many changes since the last renewal: its invoice is remembered.
      const stored = await this.prisma.subscription.findUnique({
        where: { workspaceId },
        select: { externalSubscriptionId: true, creditInvoiceRef: true },
      });
      if (stored?.creditInvoiceRef && stored.externalSubscriptionId === sub.id) {
        const ref = stored.creditInvoiceRef;
        const invoice = await this.payments.call(ctx, 'invoice.get', (p, http) =>
          p.getInvoice(http, ref),
        );
        period = paidPeriod([invoice], prices);
      }
    }
    const unpaid =
      sub.status !== 'ACTIVE' && sub.status !== 'CANCELED' && sub.latestInvoiceId
        ? await this.payments.call(ctx, 'invoice.get', (p, http) =>
            p.getInvoice(http, sub.latestInvoiceId!),
          )
        : null;

    const result = await this.prisma.$transaction(async (tx) => {
      await lockBilling(tx, workspaceId);
      const ws = await this.workspaces.lock(tx, workspaceId);
      if (!ws) return { action: 'IGNORE' as const };
      const row = await tx.subscription.findUnique({ where: { workspaceId } });
      if (
        row?.externalSubscriptionId === sub.id &&
        row.lastSyncedAt &&
        row.lastSyncedAt > askedAt
      ) {
        // Someone asked after us and has stored a newer answer.
        return { action: 'SUPERSEDED' as const };
      }
      const decision = decideSubscription(
        ws,
        row && storedChoice(row),
        {
          ...choice,
          externalId: sub.id,
          status: sub.status,
          periodEnd: sub.periodEnd,
          endedAt: sub.endedAt,
        },
        now,
      );
      if (decision.action !== 'APPLY') return decision;
      await this.store(tx, workspaceId, sub, choice, decision, period, askedAt);
      await this.workspaces.write(tx, workspaceId, decision.workspace);
      await this.recordPayments(tx, workspaceId, unpaid ? [...invoices, unpaid] : invoices);
      if (period && sub.status !== 'CANCELED') {
        await this.credits.grantPlan(tx, workspaceId, period, invoices, choice, prices, now);
      }
      for (const event of decision.events) {
        await this.audit.record(
          {
            action: `billing.${event.toLowerCase() as Lowercase<typeof event>}`,
            workspaceId,
            targetType: 'workspace',
            targetId: workspaceId,
            metadata: { planKey: choice.planKey, interval: choice.interval },
          },
          {},
          tx,
        );
      }
      return decision;
    }, BILLING_TX_OPTIONS);

    if (result.action === 'SUPERSEDED') return 'superseded';
    if (result.action === 'IGNORE') return 'ignored';
    if (result.action === 'DUPLICATE') {
      // Two plans for one workspace: stop the second; its payment needs a refund by hand.
      this.logger.error({ workspaceId, subscriptionId: sub.id }, 'billing.duplicate_subscription');
      await this.payments.call(ctx, 'subscription.cancel', (p, http) =>
        p.cancelNow(http, `dup_${sub.id}`, sub.id),
      );
      return 'duplicate';
    }
    if (result.events.length) {
      this.logger.info(
        { workspaceId, events: result.events, status: result.workspace.status },
        'billing.subscription_changed',
      );
    }
    await this.entitlements.invalidate(workspaceId);
    await this.tell(workspaceId, sub, result);
    return 'applied';
  }

  private async store(
    tx: BillingTx,
    workspaceId: string,
    sub: PaymentSubscription,
    choice: ReturnType<Payments['prices']['choiceOf']>,
    decision: Extract<SubscriptionDecision, { action: 'APPLY' }>,
    period: PaidPeriod | null,
    askedAt: Date,
  ): Promise<void> {
    const data = {
      planKey: choice.planKey,
      provider: 'STRIPE' as const,
      externalCustomerId: sub.customerId,
      externalSubscriptionId: sub.id,
      billingInterval: choice.interval,
      status: sub.status,
      extraSeats: choice.extraSeats,
      extraMailboxes: choice.extraMailboxes,
      currentPeriodStart: sub.periodStart,
      currentPeriodEnd: sub.periodEnd,
      cancelAt: sub.status === 'CANCELED' ? null : sub.cancelAt,
      gracePeriodEndsAt: decision.gracePeriodEndsAt,
      creditAnchor: period?.start ?? null,
      creditInvoiceRef: period?.invoice.id ?? null,
      externalScheduleId: sub.scheduleId,
      priceMapVersion: this.payments.prices.version,
      lastSyncedAt: askedAt,
      ...(sub.cancelAt ? {} : { stoppedForDeletion: false }),
      // No schedule any more: the planned change was applied or undone.
      ...(sub.scheduleId ? {} : NO_PENDING_CHANGE),
    };
    await tx.subscription.upsert({
      where: { workspaceId },
      create: { workspaceId, ...data },
      update: data,
    });
  }

  /** One row per fact, whichever way we heard of it. Ids and amounts only. */
  private async recordPayments(
    tx: BillingTx,
    workspaceId: string,
    invoices: readonly PaymentInvoice[],
  ): Promise<void> {
    await tx.paymentEvent.createMany({
      data: invoices
        .filter((i) => i.status === 'PAID' || i.attempts > 0)
        .map((i) => ({
          workspaceId,
          provider: 'STRIPE' as const,
          externalEventId:
            i.status === 'PAID' ? `invoice.paid:${i.id}` : `invoice.failed:${i.id}:${i.attempts}`,
          type: i.status === 'PAID' ? 'invoice.paid' : 'invoice.failed',
          externalInvoiceId: i.id,
          amountMinor: i.status === 'PAID' ? i.amountPaidMinor : i.amountDueMinor,
          currency: i.currency,
          occurredAt: i.createdAt,
        })),
      skipDuplicates: true,
    });
  }

  private async tell(
    workspaceId: string,
    sub: PaymentSubscription,
    d: Extract<SubscriptionDecision, { action: 'APPLY' }>,
  ): Promise<void> {
    const has = (e: BillingEvent) => d.events.includes(e);
    if (has('PAYMENT_FAILED')) await this.notices.paymentFailed(workspaceId, d.gracePeriodEndsAt!);
    if (has('RECOVERED')) {
      await this.notices.toOwner(
        workspaceId,
        'billing.payment_recovered',
        sub.latestInvoiceId ?? sub.id,
      );
    }
    if (has('PLAN_CHANGED')) {
      await this.notices.toOwner(
        workspaceId,
        'billing.plan_changed',
        `${sub.id}-${sub.latestInvoiceId}`,
      );
    }
    if (has('ENDED') && d.workspace.status === 'READ_ONLY') {
      await this.notices.readOnly(workspaceId, 'CANCELED', d.workspace.readOnlySince!, 0);
    }
  }

  // ---------------------------------------------------------------- checkouts

  /** Reads a hosted checkout and applies what it paid for. Returns the stored state. */
  async checkout(row: BillingCheckout, now: Date = new Date()): Promise<BillingCheckout> {
    if (!row.externalSessionId || row.status === 'COMPLETED') return row;
    const { workspaceId, id } = row;
    const cs = await this.payments.call({ workspaceId }, 'checkout.get', (p, http) =>
      p.getCheckout(http, row.externalSessionId!),
    );
    if (cs.ref.workspaceId !== workspaceId || cs.ref.checkoutId !== id) {
      throw this.mismatch('WRONG_WORKSPACE', workspaceId, cs.id);
    }
    const live = { id, status: { not: 'COMPLETED' as const } };
    if (cs.status === 'EXPIRED') {
      await this.prisma.billingCheckout.updateMany({ where: live, data: { status: 'EXPIRED' } });
    } else if (cs.status === 'COMPLETE' && row.kind === 'PACK') {
      await this.pack(row, cs, now);
    } else if (cs.status === 'COMPLETE' && cs.subscriptionId) {
      const outcome = await this.subscription(workspaceId, cs.subscriptionId, now);
      await this.prisma.billingCheckout.updateMany({
        where: live,
        data: {
          externalSubscriptionId: cs.subscriptionId,
          // Paid but not in use: a second plan, stopped just now or by an earlier event.
          ...(outcome === 'duplicate' || (outcome === 'ignored' && cs.paid)
            ? { status: 'FAILED' as const }
            : cs.paid
              ? { status: 'COMPLETED' as const, completedAt: now }
              : { status: 'PROCESSING' as const }),
        },
      });
    }
    return this.prisma.billingCheckout.findUniqueOrThrow({ where: { id } });
  }

  private async pack(row: BillingCheckout, cs: PaymentCheckout, now: Date): Promise<void> {
    const { workspaceId, id } = row;
    if (!cs.paid) {
      await this.prisma.billingCheckout.updateMany({
        where: { id, status: 'OPEN' },
        data: { status: 'PROCESSING', externalPaymentRef: cs.paymentId },
      });
      return;
    }
    const added = await this.prisma.$transaction(async (tx) => {
      await lockBilling(tx, workspaceId);
      const { count } = await tx.billingCheckout.updateMany({
        where: { id, status: { not: 'COMPLETED' } },
        data: { status: 'COMPLETED', completedAt: now, externalPaymentRef: cs.paymentId },
      });
      if (count === 0) return false;
      await tx.paymentEvent.createMany({
        data: [
          {
            workspaceId,
            provider: 'STRIPE',
            externalEventId: `pack.paid:${cs.id}`,
            type: 'pack.paid',
            amountMinor: cs.amountMinor,
            currency: cs.currency,
            occurredAt: now,
            payload: { packKey: row.packKey },
          },
        ],
        skipDuplicates: true,
      });
      return this.credits.grantPack(tx, workspaceId, row.packKey as PackKey, cs.id, now);
    }, BILLING_TX_OPTIONS);
    if (added) await this.notices.toOwner(workspaceId, 'billing.credits_added', cs.id);
  }

  // ---------------------------------------------------------------- internals

  /** A subscription counts only when our own checkout row and the provider name one workspace. */
  private async assertOurs(
    workspaceId: string,
    refWorkspaceId: string | null,
    checkoutId: string | null,
    subscriptionId: string,
  ): Promise<void> {
    if (refWorkspaceId === workspaceId && checkoutId) {
      const row = await this.prisma.billingCheckout.findFirst({
        where: { id: checkoutId, workspaceId, kind: 'SUBSCRIPTION' },
        select: { id: true },
      });
      if (row) return;
    }
    throw this.mismatch('WRONG_WORKSPACE', workspaceId, subscriptionId);
  }

  private mismatch(code: BillingMismatchError['code'], workspaceId: string, id: string) {
    this.logger.error({ workspaceId, externalId: id, code }, 'billing.mismatch');
    return new BillingMismatchError(code);
  }
}

/** Clears a planned plan change. */
export const NO_PENDING_CHANGE = {
  pendingPlanKey: null,
  pendingInterval: null,
  pendingExtraSeats: null,
  pendingExtraMailboxes: null,
  pendingChangeAt: null,
  externalScheduleId: null,
} as const;
