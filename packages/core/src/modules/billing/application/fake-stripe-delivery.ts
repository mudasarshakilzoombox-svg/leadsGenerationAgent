import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import {
  FAKE_STRIPE_WEBHOOK_SECRET,
  FakeStripe,
  PROVIDER_TRANSPORTS,
  type ProviderTransports,
  signStripePayload,
} from '../../integrations/index.js';
import { BillingWebhooks } from './billing-webhooks.js';

/**
 * INTEGRATIONS_MODE=fake only: does something as the customer (or as time passing) at the fake
 * Stripe, then delivers its signed webhooks through the real receiver.
 */
@Injectable()
export class FakeStripeDelivery {
  constructor(
    @Inject(PROVIDER_TRANSPORTS) private readonly transports: ProviderTransports,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
    private readonly webhooks: BillingWebhooks,
    private readonly prisma: PrismaService,
  ) {}

  /** 404 outside fake mode. */
  get stripe(): FakeStripe {
    if (this.env.INTEGRATIONS_MODE !== 'fake' || this.env.APP_ENV === 'production') {
      throw new DomainError('NOT_FOUND', 'Not found.');
    }
    const stripe = this.transports.for('stripe');
    if (!(stripe instanceof FakeStripe)) throw new Error('The fake Stripe is not in use');
    return stripe;
  }

  /** The `dev:billing` command: one thing time or the customer does to a workspace's plan. */
  async act(
    workspaceId: string,
    action: 'renew' | 'fail' | 'pay' | 'cancel' | 'end' | 'refund',
  ): Promise<{ done: typeof action }> {
    if (action === 'refund') {
      const pack = await this.prisma.billingCheckout.findFirst({
        where: { workspaceId, kind: 'PACK', externalPaymentRef: { not: null }, refundedAt: null },
        orderBy: { createdAt: 'desc' },
      });
      if (!pack) throw new DomainError('NOT_FOUND', 'No credit pack to refund.');
      await this.run((s) => s.refund(pack.externalPaymentRef!));
      return { done: action };
    }
    const sub = await this.prisma.subscription.findUnique({ where: { workspaceId } });
    if (!sub?.externalSubscriptionId || !sub.externalCustomerId) {
      throw new DomainError('NOT_FOUND', 'This workspace has no online plan.');
    }
    const { externalSubscriptionId: id, externalCustomerId: customer } = sub;
    await this.run(async (s) => {
      if (action === 'fail') await s.setCard(customer, 'fail');
      if (action === 'renew' || action === 'fail') await s.renew(id);
      if (action === 'pay') await s.setCard(customer, 'ok');
      if (action === 'cancel' || action === 'end') await s.cancel(id, action === 'end');
    });
    return { done: action };
  }

  async run<T>(act: (stripe: FakeStripe) => Promise<T>): Promise<T> {
    const stripe = this.stripe;
    const result = await act(stripe);
    for (const event of await stripe.takeEvents()) {
      const body = JSON.stringify(event);
      await this.webhooks.receive(
        Buffer.from(body),
        signStripePayload(body, FAKE_STRIPE_WEBHOOK_SECRET),
      );
    }
    return result;
  }
}
