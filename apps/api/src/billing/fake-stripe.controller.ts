import { Controller, Get, Param, Res } from '@nestjs/common';
import { DomainError, FakeStripeDelivery } from '@lga/core';
import type { Response } from 'express';
import { Public } from '../auth/request-context.js';
import {
  FAKE_PAGE_HEADERS,
  fakeCheckoutPage,
  fakeInvoicePage,
  fakePortalPage,
} from './fake-stripe-page.js';

const notFound = () => new DomainError('NOT_FOUND', 'Not found.');

/**
 * Stand-ins for Stripe's hosted pages (INTEGRATIONS_MODE=fake only; 404 otherwise). Like the
 * other fake provider pages they need no session: the random page id is the credential, as at
 * Stripe. Their effects reach the app only as signed webhooks.
 */
@Controller('billing/fake')
export class FakeStripeController {
  constructor(private readonly delivery: FakeStripeDelivery) {}

  @Get('checkout/:id')
  @Public()
  async checkout(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const session = await this.delivery.stripe.session(id);
    if (!session) throw notFound();
    res.set(FAKE_PAGE_HEADERS).send(fakeCheckoutPage(session));
  }

  @Get('checkout/:id/:act')
  @Public()
  async finishCheckout(
    @Param('id') id: string,
    @Param('act') act: string,
    @Res() res: Response,
  ): Promise<void> {
    const session = await this.delivery.stripe.session(id);
    if (!session || (act !== 'pay' && act !== 'later' && act !== 'failing-card')) throw notFound();
    // A reload of this link after paying goes on like the first time.
    if (session.status === 'open') {
      await this.delivery.run((stripe) => stripe.completeCheckout(id, act));
    }
    res.redirect(302, session.successUrl);
  }

  @Get('portal/:id')
  @Public()
  async portal(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const portal = await this.delivery.stripe.portal(id);
    if (!portal) throw notFound();
    res.set(FAKE_PAGE_HEADERS).send(fakePortalPage(id, portal));
  }

  @Get('portal/:id/:act')
  @Public()
  async portalAction(
    @Param('id') id: string,
    @Param('act') act: string,
    @Res() res: Response,
  ): Promise<void> {
    const portal = await this.delivery.stripe.portal(id);
    if (!portal) throw notFound();
    const subscriptionId = portal.subscription && String(portal.subscription.id);
    await this.delivery.run(async (stripe) => {
      if (act === 'card-ok') return stripe.setCard(portal.customer, 'ok');
      if (act === 'card-fail') return stripe.setCard(portal.customer, 'fail');
      if (act === 'cancel' && subscriptionId) return stripe.cancel(subscriptionId);
      if (act === 'renew' && subscriptionId) return stripe.renew(subscriptionId);
      throw notFound();
    });
    res.redirect(302, `/api/v1/billing/fake/portal/${id}`);
  }

  @Get('invoice/:id')
  @Public()
  async invoice(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const invoice = await this.delivery.stripe.invoicePage(id);
    if (!invoice) throw notFound();
    res.set(FAKE_PAGE_HEADERS).send(fakeInvoicePage(id, invoice.amount, invoice.open));
  }

  @Get('invoice/:id/pay')
  @Public()
  async payInvoice(@Param('id') id: string, @Res() res: Response): Promise<void> {
    const invoice = await this.delivery.stripe.invoicePage(id);
    if (!invoice) throw notFound();
    await this.delivery.run((stripe) => stripe.setCard(invoice.customer, 'ok'));
    res.redirect(302, `/api/v1/billing/fake/invoice/${id}`);
  }
}
