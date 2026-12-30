import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { z } from 'zod';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import type { BillingCheckout } from '../../../generated/prisma/client.js';
import { AuditService } from '../../audit/index.js';
import { parseStripeEvent, verifyStripeSignature, WebhookInbox } from '../../integrations/index.js';
import { BillingJobs } from '../infrastructure/billing-jobs.js';
import { BILLING_TX_OPTIONS, lockBilling } from './billing-ports.js';
import { Payments } from './payments.js';
import { PlanCredits } from './plan-credits.js';
import { BillingMismatchError, SubscriptionSync } from './subscription-sync.js';

const NoteSchema = z.object({
  objectId: z.string(),
  checkoutRef: z.string().nullable(),
  subscriptionId: z.string().nullable(),
  customerId: z.string().nullable(),
  paymentId: z.string().nullable(),
  chargeId: z.string().nullable(),
});
type Note = z.infer<typeof NoteSchema>;

/** A payment nobody here knows is tried this often (its checkout may arrive later), then left. */
const MAX_UNKNOWN_ATTEMPTS = 5;

export type ReceiveResult = 'accepted' | 'invalid_signature' | 'invalid_event' | 'not_set_up';

/**
 * Payment webhooks (10-billing §7, TM-09, ADR-0069). `receive` checks the signature, stores the
 * event's ids once and answers; `process` asks the provider for the real state. What an event
 * says is never applied.
 */
@Injectable()
export class BillingWebhooks {
  constructor(
    private readonly prisma: PrismaService,
    private readonly inbox: WebhookInbox,
    private readonly payments: Payments,
    private readonly sync: SubscriptionSync,
    private readonly credits: PlanCredits,
    private readonly audit: AuditService,
    private readonly jobs: BillingJobs,
    @InjectPinoLogger(BillingWebhooks.name) private readonly logger: PinoLogger,
  ) {}

  async receive(rawBody: Buffer, signature: string | undefined): Promise<ReceiveResult> {
    const secret = this.payments.webhookSecret;
    if (!secret) return 'not_set_up';
    if (!verifyStripeSignature(rawBody, signature, secret)) {
      this.logger.warn('billing.webhook_signature_invalid');
      return 'invalid_signature';
    }
    const event = parseStripeEvent(rawBody);
    if (!event) return 'invalid_event';
    const { id } = await this.inbox.store({
      provider: 'stripe',
      externalId: event.id,
      eventType: event.type,
      payload: { objectId: event.objectId, ...event.ids },
    });
    // A repeated delivery enqueues again: the job id drops it, or it finds the event done.
    await this.jobs.processWebhook(id);
    return 'accepted';
  }

  /** `webhook.process`. Throws when it should be tried again. */
  async process(webhookEventId: string): Promise<'processed' | 'ignored' | 'done'> {
    const event = await this.inbox.find(webhookEventId);
    if (!event || event.status === 'PROCESSED' || event.status === 'IGNORED') return 'done';
    const note = NoteSchema.parse(event.payload);
    try {
      const result = await this.apply(event.eventType, note);
      if (result === 'unknown' && event.attempts + 1 < MAX_UNKNOWN_ATTEMPTS) {
        await this.inbox.fail(event.id, 'UNKNOWN_PAYMENT');
        return 'ignored';
      }
      const known = typeof result === 'object';
      if (result === 'unknown') {
        this.logger.warn({ webhookEventId, type: event.eventType }, 'billing.webhook_unknown');
      }
      await this.inbox.finish(event.id, {
        status: known ? 'PROCESSED' : 'IGNORED',
        workspaceId: known ? result.workspaceId : null,
        ...(result === 'unknown' ? { note: 'UNKNOWN_PAYMENT' } : {}),
      });
      return known ? 'processed' : 'ignored';
    } catch (error) {
      await this.inbox.fail(
        event.id,
        error instanceof BillingMismatchError ? error.code : 'PROCESSING_FAILED',
      );
      // Trying again at once cannot help; a person has been told.
      if (error instanceof BillingMismatchError) return 'ignored';
      throw error;
    }
  }

  private async apply(
    type: string,
    note: Note,
  ): Promise<{ workspaceId: string } | 'irrelevant' | 'unknown'> {
    if (type.startsWith('checkout.session.')) {
      const row = await this.checkoutOf(note, note.objectId);
      if (!row) return 'unknown';
      const after = await this.sync.checkout(row);
      if (type === 'checkout.session.async_payment_failed') {
        await this.prisma.billingCheckout.updateMany({
          where: { id: after.id, status: 'PROCESSING' },
          data: { status: 'FAILED' },
        });
      }
      return row;
    }
    if (type.startsWith('customer.subscription.') || type.startsWith('invoice.')) {
      // An invoice without a subscription belongs to a credit pack: its checkout tells us.
      if (!note.subscriptionId) return 'irrelevant';
      const workspaceId =
        (
          await this.prisma.subscription.findFirst({
            where: { provider: 'STRIPE', externalSubscriptionId: note.subscriptionId },
            select: { workspaceId: true },
          })
        )?.workspaceId ?? (await this.checkoutOf(note, null))?.workspaceId;
      if (!workspaceId) return 'unknown';
      await this.sync.subscription(workspaceId, note.subscriptionId);
      return { workspaceId };
    }
    if (type === 'charge.refunded') return this.refund(note);
    if (type === 'charge.dispute.created') return this.dispute(note);
    return 'irrelevant';
  }

  private async checkoutOf(note: Note, sessionId: string | null): Promise<BillingCheckout | null> {
    if (sessionId) {
      const row = await this.prisma.billingCheckout.findFirst({
        where: { provider: 'STRIPE', externalSessionId: sessionId },
      });
      if (row) return row;
    }
    const id = z.uuid().safeParse(note.checkoutRef);
    return id.success ? this.prisma.billingCheckout.findUnique({ where: { id: id.data } }) : null;
  }

  /** The pack a payment bought, or at least the workspace that paid it. */
  private async payerOf(
    note: Note,
  ): Promise<{ workspaceId: string; checkout: BillingCheckout | null } | null> {
    const row =
      (note.paymentId &&
        (await this.prisma.billingCheckout.findFirst({
          where: { provider: 'STRIPE', externalPaymentRef: note.paymentId },
        }))) ||
      (await this.checkoutOf(note, null));
    if (row) return { workspaceId: row.workspaceId, checkout: row };
    if (!note.customerId) return null;
    const sub = await this.prisma.subscription.findFirst({
      where: { provider: 'STRIPE', externalCustomerId: note.customerId },
      select: { workspaceId: true },
    });
    return sub && { workspaceId: sub.workspaceId, checkout: null };
  }

  /** A pack refunded in full loses its remaining credits; other refunds are only recorded. */
  private async refund(note: Note): Promise<{ workspaceId: string } | 'unknown'> {
    const payer = await this.payerOf(note);
    if (!payer) return 'unknown';
    const { workspaceId } = payer;
    const charge = await this.payments.call({ workspaceId }, 'charge.get', (p, http) =>
      p.getCharge(http, note.objectId),
    );
    // The refund may overtake the payment's own event: add the credits first, then take them.
    const pack = payer.checkout?.kind === 'PACK' ? await this.sync.checkout(payer.checkout) : null;
    const ours = pack?.externalPaymentRef === charge.paymentId ? pack : null;
    await this.prisma.$transaction(async (tx) => {
      await lockBilling(tx, workspaceId);
      await tx.paymentEvent.createMany({
        data: [
          {
            workspaceId,
            provider: 'STRIPE',
            externalEventId: `refund:${charge.id}:${charge.refundedMinor}`,
            type: 'payment.refunded',
            amountMinor: charge.refundedMinor,
            currency: charge.currency,
            occurredAt: new Date(),
            payload: { full: charge.refunded },
          },
        ],
        skipDuplicates: true,
      });
      if (!ours || !charge.refunded) return;
      const { count } = await tx.billingCheckout.updateMany({
        where: { id: ours.id, refundedAt: null },
        data: { refundedAt: new Date() },
      });
      if (count) await this.credits.revokePack(tx, workspaceId, ours.externalSessionId!);
    }, BILLING_TX_OPTIONS);
    this.logger.info(
      { workspaceId, chargeId: charge.id, pack: Boolean(ours), full: charge.refunded },
      'billing.refunded',
    );
    return { workspaceId };
  }

  /** Nothing automatic: a person looks at it in the Stripe dashboard. */
  private async dispute(note: Note): Promise<{ workspaceId: string } | 'unknown'> {
    const payer = await this.payerOf(note);
    this.logger.error(
      { workspaceId: payer?.workspaceId ?? null, disputeId: note.objectId },
      'billing.payment_disputed',
    );
    if (!payer) return 'unknown';
    const { workspaceId } = payer;
    const { count } = await this.prisma.paymentEvent.createMany({
      data: [
        {
          workspaceId,
          provider: 'STRIPE',
          externalEventId: `dispute:${note.objectId}`,
          type: 'payment.disputed',
          occurredAt: new Date(),
        },
      ],
      skipDuplicates: true,
    });
    if (count) {
      await this.audit.record({
        action: 'billing.payment_disputed',
        workspaceId,
        targetType: 'workspace',
        targetId: workspaceId,
      });
    }
    return { workspaceId };
  }
}

/** `webhook-events-pending`: enqueues stored webhooks whose job was lost or has failed. */
@Injectable()
export class WebhookEventsPendingReconciler implements Reconciler {
  readonly key = 'webhook-events-pending';
  readonly description = 'Process received payment webhooks whose job was lost or failed';

  constructor(
    private readonly inbox: WebhookInbox,
    private readonly jobs: BillingJobs,
  ) {}

  async run(): Promise<ReconcileResult> {
    const rows = await this.inbox.waiting(new Date(), 200);
    for (const row of rows) await this.jobs.processWebhook(row.id, `r${row.attempts}`);
    return { examined: rows.length, acted: rows.length };
  }
}
