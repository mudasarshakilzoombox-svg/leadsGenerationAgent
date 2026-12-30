import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { AuditService } from '../../audit/index.js';
import { Payments } from './payments.js';
import { NO_PENDING_CHANGE, SubscriptionSync } from './subscription-sync.js';

/** Financial records outlive their workspace (DATABASE_DESIGN §8.1). */
export const BILLING_ARCHIVE_YEARS = 7;

/**
 * What a workspace's deletion means for its plan (WS-07 AC2, ADR-0069): the renewal stops when
 * deletion is asked for and comes back with a restore; before the purge the subscription ends and
 * the financial records are archived. Implements the workspaces module's WorkspaceLifecycleHooks.
 */
@Injectable()
export class BillingLifecycle {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: Payments,
    private readonly sync: SubscriptionSync,
    private readonly audit: AuditService,
    @InjectPinoLogger(BillingLifecycle.name) private readonly logger: PinoLogger,
  ) {}

  async onDeletionRequested(workspaceId: string): Promise<void> {
    const sub = await this.online(workspaceId);
    // Already ending by the customer's own choice: a restore must not bring it back.
    if (!sub || sub.cancelAt) return;
    await this.prisma.subscription.updateMany({
      where: { id: sub.id, workspaceId },
      data: { stoppedForDeletion: true },
    });
    await this.setRenewal(sub.externalSubscriptionId, workspaceId, false);
  }

  async onRestored(workspaceId: string): Promise<void> {
    const sub = await this.online(workspaceId);
    if (!sub?.stoppedForDeletion) return;
    await this.setRenewal(sub.externalSubscriptionId, workspaceId, true);
    await this.prisma.subscription.updateMany({
      where: { id: sub.id, workspaceId },
      data: { stoppedForDeletion: false },
    });
  }

  /** Throws when the subscription could not be ended: the purge tries again later. */
  async beforePurge(workspaceId: string): Promise<void> {
    const sub = await this.online(workspaceId);
    if (sub) {
      const id = sub.externalSubscriptionId;
      const live = await this.payments.call({ workspaceId }, 'subscription.get', (p, http) =>
        p.getSubscription(http, id),
      );
      if (live.status !== 'CANCELED') {
        await this.payments.call({ workspaceId }, 'subscription.cancel', (p, http) =>
          p.cancelNow(http, `purge_${id}`, id),
        );
      }
      await this.prisma.subscription.updateMany({
        where: { id: sub.id, workspaceId },
        data: { status: 'CANCELED', cancelAt: null },
      });
    }
    await this.archive(workspaceId);
  }

  private async setRenewal(id: string, workspaceId: string, renew: boolean): Promise<void> {
    const ctx = { workspaceId };
    const live = await this.payments.call(ctx, 'subscription.get', (p, http) =>
      p.getSubscription(http, id),
    );
    if (live.status === 'CANCELED' || Boolean(live.cancelAt) !== renew) {
      await this.sync.subscription(workspaceId, id);
      return;
    }
    const { scheduleId } = live;
    if (scheduleId) {
      await this.payments.call(ctx, 'schedule.release', (p, http) =>
        p.releaseSchedule(http, `release_${scheduleId}`, scheduleId),
      );
      await this.prisma.subscription.updateMany({
        where: { workspaceId },
        data: NO_PENDING_CHANGE,
      });
    }
    await this.payments.call(ctx, renew ? 'subscription.resume' : 'subscription.stop', (p, http) =>
      p.setCancelAtPeriodEnd(http, `renew_${renew}_${id}_${Date.now()}`, id, !renew),
    );
    await this.audit.record({
      action: renew ? 'billing.renewal_resumed' : 'billing.renewal_stopped',
      workspaceId,
      targetType: 'workspace',
      targetId: workspaceId,
      metadata: { reason: 'workspace_deletion' },
    });
    await this.sync.subscription(workspaceId, id);
  }

  private async online(workspaceId: string) {
    const sub = await this.prisma.subscription.findUnique({ where: { workspaceId } });
    if (sub?.provider !== 'STRIPE' || !sub.externalSubscriptionId || sub.status === 'CANCELED') {
      return null;
    }
    return { ...sub, externalSubscriptionId: sub.externalSubscriptionId };
  }

  /** Copies ids, amounts, plans and dates. Can run again after a crash. */
  private async archive(workspaceId: string): Promise<void> {
    const retainUntil = new Date();
    retainUntil.setUTCFullYear(retainUntil.getUTCFullYear() + BILLING_ARCHIVE_YEARS);
    const where = { workspaceId };
    const [subscriptions, grants, payments, checkouts] = await Promise.all([
      this.prisma.subscription.findMany({ where }),
      this.prisma.creditGrant.findMany({ where: { workspaceId, source: { not: 'TRIAL' } } }),
      this.prisma.paymentEvent.findMany({ where }),
      this.prisma.billingCheckout.findMany({ where: { workspaceId, status: 'COMPLETED' } }),
    ]);
    const entry = (kind: string, sourceId: string, data: object) => ({
      formerWorkspaceId: workspaceId,
      kind,
      sourceId,
      // Dates and bigints as text.
      data: JSON.parse(
        JSON.stringify(data, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
      ) as Prisma.InputJsonValue,
      retainUntil,
    });
    const data = [
      ...subscriptions.map((s) =>
        entry('SUBSCRIPTION', s.id, {
          planKey: s.planKey,
          provider: s.provider,
          externalCustomerId: s.externalCustomerId,
          externalSubscriptionId: s.externalSubscriptionId,
          billingInterval: s.billingInterval,
          extraSeats: s.extraSeats,
          extraMailboxes: s.extraMailboxes,
          currentPeriodStart: s.currentPeriodStart,
          currentPeriodEnd: s.currentPeriodEnd,
          createdAt: s.createdAt,
        }),
      ),
      ...grants.map((g) =>
        entry('CREDIT_GRANT', g.id, {
          source: g.source,
          grantedMillicredits: g.grantedMillicredits,
          remainingMillicredits: g.remainingMillicredits,
          periodStart: g.periodStart,
          expiresAt: g.expiresAt,
          externalRef: g.externalRef,
        }),
      ),
      ...payments.map((p) =>
        entry('PAYMENT', p.id, {
          provider: p.provider,
          type: p.type,
          externalEventId: p.externalEventId,
          externalInvoiceId: p.externalInvoiceId,
          amountMinor: p.amountMinor,
          currency: p.currency,
          occurredAt: p.occurredAt,
        }),
      ),
      ...checkouts.map((c) =>
        entry('CHECKOUT', c.id, {
          kind: c.kind,
          planKey: c.planKey,
          packKey: c.packKey,
          externalSessionId: c.externalSessionId,
          externalPaymentRef: c.externalPaymentRef,
          completedAt: c.completedAt,
          refundedAt: c.refundedAt,
        }),
      ),
    ];
    if (data.length === 0) return;
    const { count } = await this.prisma.billingArchive.createMany({ data, skipDuplicates: true });
    this.logger.info({ workspaceId, records: count }, 'billing.archived');
  }
}

/** `billing-archives-purge`: deletes financial records after 7 years. */
@Injectable()
export class BillingArchivesPurgeReconciler implements Reconciler {
  readonly key = 'billing-archives-purge';
  readonly description = 'Delete archived financial records after 7 years';

  constructor(private readonly prisma: PrismaService) {}

  async run(): Promise<ReconcileResult> {
    const { count } = await this.prisma.billingArchive.deleteMany({
      where: { retainUntil: { lt: new Date() } },
    });
    return { examined: count, acted: count };
  }
}
