import { z } from 'zod';
import type {
  ChangedItem,
  PaymentCharge,
  PaymentCheckout,
  PaymentInvoice,
  PaymentRef,
  PaymentsPort,
  PaymentSubscription,
  ProviderAdapter,
} from '../../adapter.js';
import type { ProviderHttp } from '../../provider-http.js';

// Stripe through its plain HTTP API (ADR-0069): form-encoded requests, JSON answers, no SDK. The
// API version is pinned, so Stripe never changes an answer under us. Every write carries an
// idempotency key: a repeated request returns the first answer and charges nothing twice.
export const STRIPE_API_VERSION = '2026-12-16.endive';

const id = z.string().min(1);
const ref = z
  .union([id, z.looseObject({ id }).transform((o) => o.id)])
  .nullish()
  .transform((v) => v ?? null);
const seconds = z.number().transform((s) => new Date(s * 1000));
const maybeSeconds = z
  .number()
  .nullish()
  .transform((s) => (s ? new Date(s * 1000) : null));
const metadata = z
  .record(z.string(), z.string())
  .nullish()
  .transform((m): PaymentRef => ({
    workspaceId: m?.workspaceId ?? null,
    checkoutId: m?.checkoutId ?? null,
  }));

const SUBSCRIPTION_STATUS = {
  active: 'ACTIVE',
  trialing: 'ACTIVE',
  past_due: 'PAST_DUE',
  unpaid: 'UNPAID',
  paused: 'UNPAID',
  incomplete: 'INCOMPLETE',
  incomplete_expired: 'CANCELED',
  canceled: 'CANCELED',
} as const;

const SubscriptionSchema = z
  .looseObject({
    id,
    customer: ref,
    status: z.enum(Object.keys(SUBSCRIPTION_STATUS) as [keyof typeof SUBSCRIPTION_STATUS]),
    items: z.looseObject({
      data: z
        .array(
          z.looseObject({
            id,
            price: z.looseObject({ id }),
            quantity: z.number().int().nullish(),
            current_period_start: seconds,
            current_period_end: seconds,
          }),
        )
        .min(1),
    }),
    cancel_at_period_end: z.boolean().nullish(),
    cancel_at: maybeSeconds,
    ended_at: maybeSeconds,
    latest_invoice: ref,
    schedule: ref,
    pending_update: z.unknown(),
    metadata,
  })
  .transform((s): PaymentSubscription => {
    const [first] = s.items.data;
    return {
      id: s.id,
      customerId: s.customer ?? '',
      status: SUBSCRIPTION_STATUS[s.status],
      items: s.items.data.map((i) => ({
        itemId: i.id,
        priceId: i.price.id,
        quantity: i.quantity ?? 1,
      })),
      periodStart: first!.current_period_start,
      periodEnd: first!.current_period_end,
      cancelAt: s.cancel_at ?? (s.cancel_at_period_end ? first!.current_period_end : null),
      endedAt: s.ended_at,
      latestInvoiceId: s.latest_invoice,
      scheduleId: s.schedule,
      hasPendingUpdate: Boolean(s.pending_update),
      ref: s.metadata,
    };
  });

const INVOICE_STATUS = {
  draft: 'DRAFT',
  open: 'OPEN',
  paid: 'PAID',
  uncollectible: 'UNCOLLECTIBLE',
  void: 'VOID',
} as const;
const INVOICE_REASON: Record<string, PaymentInvoice['reason']> = {
  subscription_create: 'CREATE',
  subscription_cycle: 'CYCLE',
  subscription_update: 'UPDATE',
};
const prorationFlag = z
  .looseObject({ proration: z.boolean().nullish() })
  .nullish()
  .transform((v) => v?.proration === true);

const InvoiceSchema = z
  .looseObject({
    id: z.string().nullish(),
    customer: ref,
    status: z.enum(Object.keys(INVOICE_STATUS) as [keyof typeof INVOICE_STATUS]).nullish(),
    billing_reason: z.string().nullish(),
    amount_paid: z.number().int().nullish(),
    amount_due: z.number().int(),
    currency: z.string().length(3),
    created: seconds,
    attempt_count: z.number().int().nullish(),
    hosted_invoice_url: z.url().nullish(),
    parent: z
      .looseObject({
        subscription_details: z.looseObject({ subscription: ref, metadata }).nullish(),
      })
      .nullish(),
    lines: z.looseObject({
      data: z.array(
        z.looseObject({
          amount: z.number().int(),
          quantity: z.number().int().nullish(),
          period: z.object({ start: seconds, end: seconds }),
          pricing: z
            .looseObject({ price_details: z.looseObject({ price: ref }).nullish() })
            .nullish(),
          parent: z
            .looseObject({
              subscription_item_details: prorationFlag,
              invoice_item_details: prorationFlag,
            })
            .nullish(),
        }),
      ),
    }),
  })
  .transform((i): PaymentInvoice => {
    const details = i.parent?.subscription_details;
    return {
      id: i.id ?? '',
      customerId: i.customer,
      subscriptionId: details?.subscription ?? null,
      status: INVOICE_STATUS[i.status ?? 'draft'],
      reason: INVOICE_REASON[i.billing_reason ?? ''] ?? 'OTHER',
      amountPaidMinor: i.amount_paid ?? 0,
      amountDueMinor: i.amount_due,
      currency: i.currency.toUpperCase(),
      createdAt: i.created,
      attempts: i.attempt_count ?? 0,
      payUrl: i.hosted_invoice_url ?? null,
      lines: i.lines.data.flatMap((l) => {
        const priceId = l.pricing?.price_details?.price;
        return priceId
          ? [
              {
                priceId,
                amountMinor: l.amount,
                quantity: l.quantity ?? 1,
                start: l.period.start,
                end: l.period.end,
                proration: Boolean(
                  l.parent?.subscription_item_details || l.parent?.invoice_item_details,
                ),
              },
            ]
          : [];
      }),
      ref: details?.metadata ?? { workspaceId: null, checkoutId: null },
    };
  });

const CheckoutSchema = z
  .looseObject({
    id,
    url: z.url().nullish(),
    status: z.enum(['open', 'complete', 'expired']),
    payment_status: z.enum(['paid', 'unpaid', 'no_payment_required']),
    customer: ref,
    subscription: ref,
    payment_intent: ref,
    amount_total: z.number().int().nullish(),
    currency: z.string().nullish(),
    created: seconds,
    metadata,
  })
  .transform((s): PaymentCheckout => ({
    id: s.id,
    url: s.url ?? null,
    status: s.status.toUpperCase() as PaymentCheckout['status'],
    paid: s.payment_status !== 'unpaid',
    customerId: s.customer,
    subscriptionId: s.subscription,
    paymentId: s.payment_intent,
    amountMinor: s.amount_total ?? null,
    currency: s.currency?.toUpperCase() ?? null,
    createdAt: s.created,
    ref: s.metadata,
  }));

const ChargeSchema = z
  .looseObject({
    id,
    payment_intent: ref,
    customer: ref,
    currency: z.string().length(3),
    amount: z.number().int(),
    amount_refunded: z.number().int(),
    refunded: z.boolean(),
  })
  .transform((c): PaymentCharge => ({
    id: c.id,
    paymentId: c.payment_intent,
    customerId: c.customer,
    currency: c.currency.toUpperCase(),
    amountMinor: c.amount,
    refundedMinor: c.amount_refunded,
    refunded: c.refunded,
  }));

const list = <T extends z.ZodType>(item: T) => z.looseObject({ data: z.array(item) });
const enc = encodeURIComponent;
const secs = (d: Date) => String(Math.floor(d.getTime() / 1000));

/** `{a: {b: 1}, c: [{d: 2}]}` → `a[b]=1&c[0][d]=2`; null and undefined are left out. */
export function toForm(value: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === null) continue;
    const name = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') Object.assign(out, toForm(v as Record<string, unknown>, name));
    else out[name] = `${v as string | number | boolean}`;
  }
  return out;
}

const post = <T>(
  http: ProviderHttp,
  key: string,
  path: string,
  form: Record<string, unknown>,
  schema: z.ZodType<T>,
) =>
  http.json({
    method: 'POST',
    path,
    form: toForm(form),
    headers: { 'Idempotency-Key': key },
    schema,
  });

const items = (list_: ChangedItem[]) =>
  list_.map((i) => ({ id: i.itemId, price: i.priceId, quantity: i.quantity }));

const payments: PaymentsPort = {
  createCheckout: (http, key, i) =>
    post(
      http,
      key,
      '/v1/checkout/sessions',
      {
        mode: i.mode === 'PACK' ? 'payment' : 'subscription',
        line_items: i.lines
          .filter((l) => l.quantity > 0)
          .map((l) => ({ price: l.priceId, quantity: l.quantity })),
        success_url: i.successUrl,
        cancel_url: i.cancelUrl,
        expires_at: secs(i.expiresAt),
        client_reference_id: i.ref.checkoutId,
        metadata: i.ref,
        ...(i.mode === 'PACK'
          ? { payment_intent_data: { metadata: i.ref }, invoice_creation: { enabled: true } }
          : { subscription_data: { metadata: i.ref } }),
        // Stripe Tax works out VAT and sales tax; business customers can enter their tax number.
        automatic_tax: { enabled: true },
        tax_id_collection: { enabled: true },
        ...(i.customerId
          ? { customer: i.customerId, customer_update: { address: 'auto', name: 'auto' } }
          : {}),
      },
      CheckoutSchema,
    ),
  getCheckout: (http, sid) =>
    http.json({
      method: 'GET',
      path: `/v1/checkout/sessions/${enc(sid)}`,
      schema: CheckoutSchema,
    }),
  async findCheckout(http, paymentId) {
    const res = await http.json({
      method: 'GET',
      path: '/v1/checkout/sessions',
      query: { payment_intent: paymentId, limit: 1 },
      schema: list(CheckoutSchema),
    });
    return res.data[0] ?? null;
  },
  expireCheckout: (http, key, sid) =>
    post(http, key, `/v1/checkout/sessions/${enc(sid)}/expire`, {}, CheckoutSchema),
  createPortal: (http, key, i) =>
    post(
      http,
      key,
      '/v1/billing_portal/sessions',
      { customer: i.customerId, return_url: i.returnUrl },
      z.looseObject({ url: z.url() }).transform((p) => ({ url: p.url })),
    ),
  getSubscription: (http, sid) =>
    http.json({
      method: 'GET',
      path: `/v1/subscriptions/${enc(sid)}`,
      schema: SubscriptionSchema,
    }),
  async previewChange(http, i) {
    const invoice = await http.json({
      method: 'POST',
      path: '/v1/invoices/create_preview',
      form: toForm({
        subscription: i.subscriptionId,
        subscription_details: {
          items: items(i.items),
          proration_behavior: 'always_invoice',
          proration_date: i.pricedAt,
        },
      }),
      schema: InvoiceSchema,
    });
    return { dueNowMinor: invoice.amountDueMinor, currency: invoice.currency };
  },
  changeNow: (http, key, i) =>
    post(
      http,
      key,
      `/v1/subscriptions/${enc(i.subscriptionId)}`,
      {
        items: items(i.items),
        payment_behavior: 'pending_if_incomplete',
        proration_behavior: 'always_invoice',
        proration_date: i.pricedAt,
      },
      SubscriptionSchema,
    ),
  async changeAtPeriodEnd(http, key, { subscription: s, lines, yearly }) {
    const Schedule = z.looseObject({ id });
    // Stripe takes no phases together with `from_subscription`: create it first, then plan it.
    const schedule = await post(
      http,
      `${key}_create`,
      '/v1/subscription_schedules',
      { from_subscription: s.id },
      Schedule,
    );
    const phase = {
      automatic_tax: { enabled: true },
      proration_behavior: 'none',
      metadata: s.ref,
    };
    const lineItems = (l: Array<{ priceId: string; quantity: number }>) =>
      l.filter((x) => x.quantity > 0).map((x) => ({ price: x.priceId, quantity: x.quantity }));
    await post(
      http,
      `${key}_plan`,
      `/v1/subscription_schedules/${enc(schedule.id)}`,
      {
        end_behavior: 'release',
        phases: [
          // The running phase must be sent again, or Stripe drops its settings.
          {
            ...phase,
            items: lineItems(s.items),
            start_date: secs(s.periodStart),
            end_date: secs(s.periodEnd),
          },
          {
            ...phase,
            items: lineItems(lines),
            duration: { interval: yearly ? 'year' : 'month', interval_count: 1 },
          },
        ],
      },
      Schedule,
    );
    return schedule.id;
  },
  async releaseSchedule(http, key, sid) {
    await post(
      http,
      key,
      `/v1/subscription_schedules/${enc(sid)}/release`,
      {},
      z.looseObject({ id }),
    );
  },
  setCancelAtPeriodEnd: (http, key, sid, cancel) =>
    post(
      http,
      key,
      `/v1/subscriptions/${enc(sid)}`,
      { cancel_at_period_end: cancel },
      SubscriptionSchema,
    ),
  cancelNow: (http, key, sid) =>
    http.json({
      method: 'DELETE',
      path: `/v1/subscriptions/${enc(sid)}`,
      headers: { 'Idempotency-Key': key },
      schema: SubscriptionSchema,
    }),
  getInvoice: (http, iid) =>
    http.json({ method: 'GET', path: `/v1/invoices/${enc(iid)}`, schema: InvoiceSchema }),
  async paidInvoices(http, subscriptionId) {
    const res = await http.json({
      method: 'GET',
      path: '/v1/invoices',
      query: { subscription: subscriptionId, status: 'paid', limit: 10 },
      schema: list(InvoiceSchema),
    });
    return res.data;
  },
  getCharge: (http, cid) =>
    http.json({ method: 'GET', path: `/v1/charges/${enc(cid)}`, schema: ChargeSchema }),
};

export const stripeAdapter: ProviderAdapter = {
  key: 'stripe',
  authHeaders: (secret) => ({
    authorization: `Bearer ${secret}`,
    'Stripe-Version': STRIPE_API_VERSION,
  }),
  errorMessage(body) {
    const parsed = z
      .looseObject({ error: z.looseObject({ message: z.string().optional() }) })
      .safeParse(body);
    return parsed.success ? (parsed.data.error.message ?? null) : null;
  },
  // 409: the same idempotency key is still running, or the object is locked. Worth a retry.
  classifyFailure: (status) => (status === 409 ? 'UNAVAILABLE' : null),
  async testCredentials(http) {
    await http.json({
      method: 'GET',
      path: '/v1/balance',
      schema: z.looseObject({ object: z.literal('balance') }),
    });
    return { plan: null };
  },
  payments,
};
