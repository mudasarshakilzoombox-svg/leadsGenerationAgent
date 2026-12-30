import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type {
  ChangePlan,
  ChangePreview,
  ChangeResult,
  HostedPage,
  OverLimit,
  PlanChoice,
  StartCheckout,
} from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import type { Subscription } from '../../../generated/prisma/client.js';
import { PLANS } from '../../../platform/billing/plans.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import type { ChangedItem, PaymentSubscription } from '../../integrations/index.js';
import {
  changeTiming,
  creditWindow,
  overLimits,
  proratedCredits,
  quoteIsFresh,
} from '../domain/index.js';
import {
  BILLING_TX_OPTIONS,
  lockBilling,
  PLAN_USAGE,
  type PlanUsage,
  WORKSPACE_BILLING_STORE,
  type WorkspaceBillingStore,
} from './billing-ports.js';
import { BillingQueries } from './billing.queries.js';
import { forCustomer, Payments } from './payments.js';
import { NO_PENDING_CHANGE, SubscriptionSync } from './subscription-sync.js';

/** How long a hosted payment page stays open (the provider's minimum is 30 minutes). */
const CHECKOUT_TTL_MS = 60 * 60_000;
const RUNNING = ['ACTIVE', 'PAST_DUE', 'UNPAID'];

const conflict = (detail: string, extensions?: Record<string, unknown>) =>
  new DomainError('CONFLICT', detail, extensions ? { extensions } : {});

interface PlannedChange {
  row: Subscription & { externalSubscriptionId: string };
  sub: PaymentSubscription;
  from: PlanChoice;
  when: 'NOW' | 'PERIOD_END';
  over: OverLimit[];
}

/**
 * What an Owner does on the Billing page (BIL-01, BIL-02, BIL-04, BIL-06, ADR-0069). The client
 * names plans, packs and quantities; prices come from the price map. Nothing here changes a plan
 * or adds credits by itself: SubscriptionSync does, from what the provider confirms.
 */
@Injectable()
export class BillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: Payments,
    private readonly sync: SubscriptionSync,
    private readonly queries: BillingQueries,
    private readonly audit: AuditService,
    @Inject(PLAN_USAGE) private readonly usage: PlanUsage,
    @Inject(WORKSPACE_BILLING_STORE) private readonly workspaces: WorkspaceBillingStore,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
    @InjectPinoLogger(BillingService.name) private readonly logger: PinoLogger,
  ) {}

  // ---------------------------------------------------------------- checkout and portal

  async startCheckout(
    access: WorkspaceAccess,
    input: StartCheckout,
    meta: RequestMeta,
  ): Promise<HostedPage> {
    const { workspaceId, userId } = access;
    const { prices } = this.payments.require();
    const ctx = { workspaceId, actorUserId: userId };
    await this.closeOpenCheckouts(ctx, input.kind);

    const expiresAt = new Date(Date.now() + CHECKOUT_TTL_MS);
    const { row, customerId } = await this.prisma.$transaction(async (tx) => {
      await lockBilling(tx, workspaceId);
      const ws = await this.workspaces.lock(tx, workspaceId);
      const sub = await tx.subscription.findUnique({ where: { workspaceId } });
      if (!ws || ws.status === 'CLOSED' || ws.status === 'PENDING_DELETION') {
        throw new DomainError('WORKSPACE_RESTRICTED', 'This workspace is being deleted.');
      }
      if (input.kind === 'SUBSCRIPTION' && sub && RUNNING.includes(sub.status)) {
        throw conflict('This workspace already has a plan. Change it instead.');
      }
      // Owner decision 3: packs top up a paid plan.
      if (input.kind === 'PACK' && ws.status !== 'ACTIVE') {
        throw conflict('Credit packs are for paid plans. Choose a plan first.');
      }
      const open = await tx.billingCheckout.findFirst({
        where: {
          workspaceId,
          kind: input.kind,
          status: 'OPEN',
          createdAt: { gt: new Date(Date.now() - 30_000) },
        },
        select: { id: true },
      });
      if (open) throw conflict('Another payment was just started. Try again in a moment.');
      const created = await tx.billingCheckout.create({
        data: {
          workspaceId,
          provider: 'STRIPE',
          kind: input.kind,
          priceMapVersion: prices.version,
          createdByUserId: userId,
          expiresAt,
          ...(input.kind === 'PACK'
            ? { packKey: input.packKey }
            : {
                planKey: input.planKey,
                billingInterval: input.interval,
                extraSeats: input.extraSeats,
                extraMailboxes: input.extraMailboxes,
              }),
        },
      });
      return { row: created, customerId: sub?.externalCustomerId ?? null };
    }, BILLING_TX_OPTIONS);

    const base = await this.billingUrl(workspaceId);
    try {
      const session = await this.payments.call(ctx, 'checkout.create', (p, http) =>
        p.createCheckout(http, `checkout_${row.id}`, {
          mode: input.kind,
          lines:
            input.kind === 'PACK'
              ? [{ priceId: prices.idOf({ type: 'PACK', packKey: input.packKey }), quantity: 1 }]
              : prices.lines(input),
          ref: { workspaceId, checkoutId: row.id },
          customerId,
          successUrl: `${base}/return?checkout=${row.id}`,
          cancelUrl: base,
          expiresAt,
        }),
      );
      if (!session.url) throw new Error('The new checkout has no page');
      await this.prisma.billingCheckout.update({
        where: { id: row.id },
        data: { externalSessionId: session.id },
      });
      await this.audit.record(
        {
          action: 'billing.checkout_started',
          workspaceId,
          actorUserId: userId,
          targetType: 'billing_checkout',
          targetId: row.id,
          metadata:
            input.kind === 'PACK'
              ? { packKey: input.packKey }
              : { planKey: input.planKey, interval: input.interval },
        },
        meta,
      );
      return { url: session.url };
    } catch (error) {
      await this.prisma.billingCheckout.updateMany({
        where: { id: row.id, status: 'OPEN' },
        data: { status: 'FAILED' },
      });
      return forCustomer(() => Promise.reject(error as Error));
    }
  }

  /** Closes older payment pages of the same kind, so one purchase is never paid twice. */
  private async closeOpenCheckouts(
    ctx: { workspaceId: string; actorUserId: string },
    kind: StartCheckout['kind'],
  ): Promise<void> {
    const open = await this.prisma.billingCheckout.findMany({
      where: {
        workspaceId: ctx.workspaceId,
        kind,
        status: 'OPEN',
        externalSessionId: { not: null },
      },
    });
    for (const row of open) {
      const now = await forCustomer(() => this.sync.checkout(row));
      if (now.status !== 'OPEN') {
        if (kind === 'SUBSCRIPTION' && now.status !== 'EXPIRED') {
          throw conflict('A payment for this workspace has just been made. Reload the page.');
        }
        continue;
      }
      await forCustomer(() =>
        this.payments.call(ctx, 'checkout.expire', (p, http) =>
          p.expireCheckout(http, `expire_${row.id}`, row.externalSessionId!),
        ),
      );
      await this.prisma.billingCheckout.updateMany({
        where: { id: row.id, status: 'OPEN' },
        data: { status: 'EXPIRED' },
      });
    }
  }

  async openPortal(access: WorkspaceAccess, requestId: string | undefined): Promise<HostedPage> {
    const { workspaceId, userId } = access;
    this.payments.require();
    const sub = await this.prisma.subscription.findUnique({ where: { workspaceId } });
    if (!sub?.externalCustomerId) throw conflict('There is nothing to manage yet. Choose a plan.');
    const customerId = sub.externalCustomerId;
    const returnUrl = await this.billingUrl(workspaceId);
    const key = `portal_${workspaceId}_${requestId ?? Date.now()}`;
    return forCustomer(() =>
      this.payments.call({ workspaceId, actorUserId: userId }, 'portal.create', (p, http) =>
        p.createPortal(http, key, { customerId, returnUrl }),
      ),
    );
  }

  // ---------------------------------------------------------------- plan changes

  async previewChange(access: WorkspaceAccess, to: PlanChoice): Promise<ChangePreview> {
    const { workspaceId, userId } = access;
    const plan = await this.plan(access, to);
    const pricedAt = Math.floor(Date.now() / 1000);
    const at = new Date(pricedAt * 1000);
    if (plan.when === 'PERIOD_END') {
      return {
        when: plan.when,
        effectiveAt: plan.sub.periodEnd.toISOString(),
        dueNowMinor: 0,
        currency: this.payments.prices.currency,
        creditsNow: 0,
        overLimits: plan.over,
        pricedAt,
      };
    }
    const price = await forCustomer(() =>
      this.payments.call({ workspaceId, actorUserId: userId }, 'invoice.preview', (p, http) =>
        p.previewChange(http, {
          subscriptionId: plan.sub.id,
          items: this.items(plan.sub, to),
          pricedAt,
        }),
      ),
    );
    const { from, sub } = plan;
    const credits = (key: PlanChoice['planKey']) => PLANS[key].limits.monthlyCredits;
    const window = creditWindow(
      { start: sub.periodStart, end: sub.periodEnd, interval: from.interval },
      at,
    );
    return {
      when: plan.when,
      effectiveAt: at.toISOString(),
      dueNowMinor: price.dueNowMinor,
      currency: price.currency,
      // Monthly to yearly starts a new period with a full month of credits.
      creditsNow:
        from.interval !== to.interval
          ? credits(to.planKey)
          : window
            ? proratedCredits(credits(from.planKey), credits(to.planKey), window, at)
            : 0,
      overLimits: plan.over,
      pricedAt,
    };
  }

  async changePlan(
    access: WorkspaceAccess,
    input: ChangePlan,
    meta: RequestMeta,
  ): Promise<ChangeResult> {
    const { workspaceId, userId } = access;
    const { pricedAt, ...to } = input;
    const { row, sub, when, over } = await this.plan(access, to);
    if (over.length) {
      throw new DomainError(
        'QUOTA_EXCEEDED',
        'You use more than the new plan includes. Reduce it first, then change the plan.',
        { extensions: { overLimits: over } },
      );
    }
    if (when === 'NOW' && !quoteIsFresh(pricedAt, new Date())) {
      throw conflict('The price shown is out of date. Check the new price and confirm again.', {
        reason: 'PRICE_EXPIRED',
      });
    }
    const ctx = { workspaceId, actorUserId: userId };
    // The same confirmed change gives the same key: a repeated click never pays twice.
    const key = `change_${createHash('sha256')
      .update(JSON.stringify([sub.id, sub.latestInvoiceId, sub.scheduleId, to, pricedAt]))
      .digest('hex')
      .slice(0, 40)}`;
    await this.releaseSchedule(ctx, row, sub);

    let result: ChangeResult['result'];
    let paymentUrl: string | null = null;
    if (when === 'NOW') {
      const after = await forCustomer(() =>
        this.payments.call(ctx, 'subscription.change', (p, http) =>
          p.changeNow(http, key, {
            subscriptionId: sub.id,
            items: this.items(sub, to),
            pricedAt,
          }),
        ),
      );
      result = after.hasPendingUpdate ? 'PAYMENT_NEEDED' : 'CHANGED';
      if (after.hasPendingUpdate && after.latestInvoiceId) {
        const invoice = await forCustomer(() =>
          this.payments.call(ctx, 'invoice.get', (p, http) =>
            p.getInvoice(http, after.latestInvoiceId!),
          ),
        );
        paymentUrl = invoice.payUrl;
      }
      await this.syncNow(workspaceId, sub.id);
    } else {
      result = 'SCHEDULED';
      const scheduleId = await forCustomer(() =>
        this.payments.call(ctx, 'subscription.schedule', (p, http) =>
          p.changeAtPeriodEnd(http, key, {
            subscription: sub,
            lines: this.payments.prices.lines(to),
            yearly: to.interval === 'ANNUAL',
          }),
        ),
      );
      await this.prisma.subscription.updateMany({
        where: { workspaceId, externalSubscriptionId: sub.id },
        data: {
          pendingPlanKey: to.planKey,
          pendingInterval: to.interval,
          pendingExtraSeats: to.extraSeats,
          pendingExtraMailboxes: to.extraMailboxes,
          pendingChangeAt: sub.periodEnd,
          externalScheduleId: scheduleId,
          // An answer from before the schedule existed must not clear it.
          lastSyncedAt: new Date(),
        },
      });
    }
    await this.audit.record(
      {
        action: 'billing.change_requested',
        workspaceId,
        actorUserId: userId,
        targetType: 'workspace',
        targetId: workspaceId,
        metadata: { ...to, result },
      },
      meta,
    );
    return { result, paymentUrl, state: await this.queries.state(workspaceId) };
  }

  /** "Keep my plan": undoes a planned change, or a cancellation before it takes effect. */
  async undoChange(access: WorkspaceAccess, meta: RequestMeta): Promise<ChangeResult> {
    const { workspaceId, userId } = access;
    const ctx = { workspaceId, actorUserId: userId };
    const { row, sub } = await this.running(ctx);
    if (!sub.scheduleId && !sub.cancelAt) throw conflict('There is no change to undo.');
    await this.releaseSchedule(ctx, row, sub);
    if (sub.cancelAt) {
      await forCustomer(() =>
        this.payments.call(ctx, 'subscription.resume', (p, http) =>
          p.setCancelAtPeriodEnd(http, `resume_${sub.id}_${Date.now()}`, sub.id, false),
        ),
      );
    }
    await this.syncNow(workspaceId, sub.id);
    await this.audit.record(
      {
        action: sub.cancelAt ? 'billing.renewal_resumed' : 'billing.change_undone',
        workspaceId,
        actorUserId: userId,
        targetType: 'workspace',
        targetId: workspaceId,
      },
      meta,
    );
    return { result: 'CHANGED', paymentUrl: null, state: await this.queries.state(workspaceId) };
  }

  // ---------------------------------------------------------------- internals

  private async plan(access: WorkspaceAccess, to: PlanChoice): Promise<PlannedChange> {
    const { workspaceId, userId } = access;
    const { row, sub } = await this.running({ workspaceId, actorUserId: userId });
    if (sub.status !== 'ACTIVE') {
      throw conflict('Pay the open invoice first. Then you can change the plan.');
    }
    if (sub.cancelAt) throw conflict('This plan is ending. Keep it first, then change it.');
    const from = this.payments.prices.choiceOf(sub.items);
    const when = changeTiming(from, to);
    if (when === 'SAME') throw conflict('This is the plan you already have.');
    if (when === 'MIXED') {
      throw conflict(
        'This adds one thing and removes another. Add first, then remove in a second change.',
      );
    }
    return { row, sub, from, when, over: overLimits(to, await this.usage.count(workspaceId)) };
  }

  /** The workspace's own online subscription, as the provider has it now. */
  private async running(ctx: { workspaceId: string; actorUserId: string }) {
    this.payments.require();
    const row = await this.prisma.subscription.findUnique({
      where: { workspaceId: ctx.workspaceId },
    });
    if (row?.provider === 'MANUAL') {
      throw conflict('Your plan is arranged with us directly. Contact us to change it.');
    }
    if (!row?.externalSubscriptionId || !RUNNING.includes(row.status)) {
      throw conflict('This workspace has no running plan.');
    }
    const externalSubscriptionId = row.externalSubscriptionId;
    const sub = await forCustomer(() =>
      this.payments.call(ctx, 'subscription.get', (p, http) =>
        p.getSubscription(http, externalSubscriptionId),
      ),
    );
    if (!RUNNING.includes(sub.status)) {
      await this.syncNow(ctx.workspaceId, sub.id);
      throw conflict('This workspace has no running plan.');
    }
    return { row: { ...row, externalSubscriptionId }, sub };
  }

  private async releaseSchedule(
    ctx: { workspaceId: string; actorUserId: string },
    row: Subscription,
    sub: PaymentSubscription,
  ): Promise<void> {
    const { scheduleId } = sub;
    if (!scheduleId) return;
    await forCustomer(() =>
      this.payments.call(ctx, 'schedule.release', (p, http) =>
        p.releaseSchedule(http, `release_${scheduleId}`, scheduleId),
      ),
    );
    sub.scheduleId = null;
    await this.prisma.subscription.updateMany({
      where: { id: row.id, workspaceId: ctx.workspaceId },
      data: { ...NO_PENDING_CHANGE, lastSyncedAt: new Date() },
    });
  }

  /** The subscription's lines after the change, keeping the provider's item ids. */
  private items(sub: PaymentSubscription, to: PlanChoice): ChangedItem[] {
    const { prices } = this.payments;
    return prices.lines(to).flatMap((line) => {
      const item = sub.items.find((i) => prices.itemOf(i.priceId)?.type === line.type);
      if (!item && line.quantity === 0) return [];
      return [{ itemId: item?.itemId ?? null, priceId: line.priceId, quantity: line.quantity }];
    });
  }

  /** Right after a change. If it fails, the provider's webhook brings the same result. */
  private async syncNow(workspaceId: string, subscriptionId: string): Promise<void> {
    try {
      await this.sync.subscription(workspaceId, subscriptionId);
    } catch (error) {
      this.logger.warn({ err: error, workspaceId }, 'billing.sync_after_change_failed');
    }
  }

  private async billingUrl(workspaceId: string): Promise<string> {
    const ws = await this.prisma.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: { slug: true },
    });
    return new URL(`/${ws.slug}/billing`, this.env.APP_ORIGIN).href;
  }
}
