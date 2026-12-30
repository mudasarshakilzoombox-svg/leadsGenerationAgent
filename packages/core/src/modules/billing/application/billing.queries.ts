import { Injectable } from '@nestjs/common';
import type { CheckoutState, SubscriptionState } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import { CREDIT_PACKS, PLANS } from '../../../platform/billing/plans.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { paymentBlocks } from '../domain/index.js';
import { Payments } from './payments.js';
import { SubscriptionSync } from './subscription-sync.js';

const iso = (d: Date | null) => d?.toISOString() ?? null;

@Injectable()
export class BillingQueries {
  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: Payments,
    private readonly sync: SubscriptionSync,
    @InjectPinoLogger(BillingQueries.name) private readonly logger: PinoLogger,
  ) {}

  async state(workspaceId: string, now: Date = new Date()): Promise<SubscriptionState> {
    const ws = await this.prisma.workspace.findUniqueOrThrow({
      where: { id: workspaceId },
      select: {
        status: true,
        planKey: true,
        trialEndsAt: true,
        readOnlySince: true,
        readOnlyReason: true,
        subscription: true,
      },
    });
    const s = ws.subscription;
    return {
      workspaceStatus: ws.status,
      planKey: ws.planKey,
      trialEndsAt: iso(ws.trialEndsAt),
      readOnly:
        ws.readOnlySince && ws.readOnlyReason
          ? { since: ws.readOnlySince.toISOString(), reason: ws.readOnlyReason }
          : null,
      paymentsAvailable: this.payments.available,
      subscription: s && {
        status: s.status,
        selfService: s.provider !== 'MANUAL',
        planKey: s.planKey,
        interval: s.billingInterval,
        extraSeats: s.extraSeats,
        extraMailboxes: s.extraMailboxes,
        currentPeriodEnd: iso(s.currentPeriodEnd),
        cancelAt: iso(s.cancelAt),
        gracePeriodEndsAt: iso(s.gracePeriodEndsAt),
        graceOver: ws.status === 'PAST_DUE' && paymentBlocks(ws.status, s.gracePeriodEndsAt, now),
        pendingChange:
          s.pendingPlanKey && s.pendingInterval && s.pendingChangeAt
            ? {
                planKey: s.pendingPlanKey,
                interval: s.pendingInterval,
                extraSeats: s.pendingExtraSeats ?? 0,
                extraMailboxes: s.pendingExtraMailboxes ?? 0,
                at: s.pendingChangeAt.toISOString(),
              }
            : null,
      },
    };
  }

  /**
   * The return page polls this. While the payment is not confirmed it asks the provider, so a
   * late webhook never keeps a paying customer waiting; the answer is applied the same way.
   */
  async checkout(access: WorkspaceAccess, id: string): Promise<CheckoutState> {
    const { workspaceId } = access;
    let row = await this.prisma.billingCheckout.findFirst({ where: { id, workspaceId } });
    if (!row) throw new DomainError('NOT_FOUND', 'Payment not found.');
    if ((row.status === 'OPEN' || row.status === 'PROCESSING') && this.payments.available) {
      try {
        row = await this.sync.checkout(row);
      } catch (error) {
        this.logger.warn({ err: error, workspaceId, checkoutId: id }, 'billing.return_sync_failed');
      }
    }
    const done = row.status === 'COMPLETED';
    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      planKey: row.planKey,
      packKey: row.packKey,
      credits: !done
        ? null
        : row.kind === 'PACK'
          ? CREDIT_PACKS[row.packKey as keyof typeof CREDIT_PACKS].credits
          : PLANS[row.planKey as keyof typeof PLANS].limits.monthlyCredits,
    };
  }
}
