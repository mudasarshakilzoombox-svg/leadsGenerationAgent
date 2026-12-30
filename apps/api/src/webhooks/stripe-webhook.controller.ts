import { Body, Controller, Headers, Post, Res } from '@nestjs/common';
import { BillingWebhooks, type ReceiveResult } from '@lga/core';
import type { Response } from 'express';
import { Public } from '../auth/request-context.js';

/** Stripe repeats anything but a 2xx for days, so only a real problem gets another answer. */
const ANSWERS: Record<ReceiveResult, number> = {
  accepted: 200,
  invalid_signature: 400,
  invalid_event: 400,
  not_set_up: 404,
};

/**
 * `POST /webhooks/stripe` (10-billing §7, ADR-0069), outside /api/v1. The signature over the raw
 * bytes is the credential: no session, and `/webhooks/` is exempt from the CSRF check. The body
 * is kept as bytes by the raw parser in configure-app. The event is stored, answered and
 * processed later; a failure to store it is a 500, which makes Stripe send it again.
 */
@Controller('webhooks')
export class StripeWebhookController {
  constructor(private readonly webhooks: BillingWebhooks) {}

  @Post('stripe')
  @Public()
  async receive(
    @Body() body: unknown,
    @Headers('stripe-signature') signature: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const raw = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
    const result = await this.webhooks.receive(raw, signature);
    res.status(ANSWERS[result]).json({ received: result === 'accepted' });
  }
}
