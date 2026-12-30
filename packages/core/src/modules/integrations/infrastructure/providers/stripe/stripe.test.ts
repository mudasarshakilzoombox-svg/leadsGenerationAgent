// P5.2 (ADR-0069): signature check, what is kept of an event, and the adapter's requests/answers.
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { ProviderHttp } from '../../provider-http.js';
import { parseStripeEvent } from './stripe-event.js';
import {
  SIGNATURE_TOLERANCE_SECONDS,
  signStripePayload,
  verifyStripeSignature,
} from './stripe-signature.js';
import { stripeAdapter, toForm } from './stripe.adapter.js';

const NOW = new Date('2027-01-10T12:00:00.000Z');
const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
const SECRET = 'test-signing-secret';

describe('verifyStripeSignature', () => {
  const body = '{"id":"evt_1"}';
  const raw = Buffer.from(body);
  const good = signStripePayload(body, SECRET, NOW);

  it('accepts a fresh signature and nothing changed, missing or foreign', () => {
    expect(verifyStripeSignature(raw, good, SECRET, NOW)).toBe(true);
    expect(verifyStripeSignature(Buffer.from(`${body} `), good, SECRET, NOW)).toBe(false);
    expect(verifyStripeSignature(raw, good, 'another-secret', NOW)).toBe(false);
    for (const header of [undefined, '', 'garbage', 't=1', good.split(',')[1], `t=x,v1=00`]) {
      expect(verifyStripeSignature(raw, header, SECRET, NOW)).toBe(false);
    }
  });

  it('refuses a signature that is too old or from the future', () => {
    const edge = SIGNATURE_TOLERANCE_SECONDS;
    expect(verifyStripeSignature(raw, good, SECRET, at(edge))).toBe(true);
    expect(verifyStripeSignature(raw, good, SECRET, at(edge + 1))).toBe(false);
    expect(verifyStripeSignature(raw, good, SECRET, at(-edge - 1))).toBe(false);
  });

  it('accepts either signature while the secret is being rotated', () => {
    const [t, v1] = good.split(',');
    const other = signStripePayload(body, 'old-secret', NOW).split(',')[1];
    expect(verifyStripeSignature(raw, `${t},${other},${v1}`, SECRET, NOW)).toBe(true);
    expect(verifyStripeSignature(raw, `${t},${v1},${other},v0=abc`, SECRET, NOW)).toBe(true);
    expect(verifyStripeSignature(raw, `${t},${other}`, SECRET, NOW)).toBe(false);
  });

  it('a second timestamp does not replace the signed one', () => {
    const late = at(SIGNATURE_TOLERANCE_SECONDS + 60);
    const header = `${good},t=${Math.floor(late.getTime() / 1000)}`;
    expect(verifyStripeSignature(raw, header, SECRET, late)).toBe(false);
  });
});

describe('parseStripeEvent', () => {
  const event = (type: string, object: Record<string, unknown>) =>
    Buffer.from(JSON.stringify({ id: 'evt_1', type, created: 1_800_000_000, data: { object } }));

  it('keeps only ids, never customer details or amounts', () => {
    const note = parseStripeEvent(
      event('checkout.session.completed', {
        id: 'cs_1',
        client_reference_id: 'c-1',
        customer: 'cus_1',
        subscription: 'sub_1',
        amount_total: 4900,
        customer_details: { email: 'pat@buyer.test', name: 'Pat Buyer' },
      }),
    );
    expect(note).toMatchObject({
      objectId: 'cs_1',
      ids: { checkoutRef: 'c-1', customerId: 'cus_1', subscriptionId: 'sub_1' },
    });
    expect(JSON.stringify(note)).not.toMatch(/buyer|4900/i);
  });

  it('finds the subscription of an invoice and of a subscription event', () => {
    const parent = {
      subscription_details: { subscription: 'sub_9', metadata: { checkoutId: 'c-9' } },
    };
    expect(parseStripeEvent(event('invoice.paid', { id: 'in_1', parent }))!.ids).toMatchObject({
      subscriptionId: 'sub_9',
      checkoutRef: 'c-9',
    });
    expect(
      parseStripeEvent(event('customer.subscription.deleted', { id: 'sub_3' }))!.ids.subscriptionId,
    ).toBe('sub_3');
  });

  it('is null for anything that is not an event', () => {
    for (const bad of ['', 'x', '[]', '{}', '{"id":"evt_1","type":"a","created":1,"data":{}}']) {
      expect(parseStripeEvent(Buffer.from(bad))).toBeNull();
    }
  });
});

interface Sent {
  method: string;
  path: string;
  form?: Record<string, string>;
  headers?: Record<string, string>;
}
/** Answers each request in turn and records it. */
function http(...answers: unknown[]) {
  const sent: Sent[] = [];
  const client = {
    json: (req: Sent & { schema: z.ZodType }) => {
      const { schema, ...rest } = req;
      sent.push(rest);
      // Rejects, like the real client, when the answer has an unknown shape.
      return new Promise((resolve) => resolve(schema.parse(answers[sent.length - 1])));
    },
  } as unknown as ProviderHttp;
  return { client, sent };
}
const payments = stripeAdapter.payments!;
const T0 = 1_800_000_000;
const T1 = T0 + 30 * 86_400;
const subscription = (over: Record<string, unknown> = {}) => ({
  id: 'sub_1',
  customer: { id: 'cus_1', object: 'customer' },
  status: 'active',
  items: {
    data: [
      {
        id: 'si_1',
        price: { id: 'price_plan' },
        quantity: 1,
        current_period_start: T0,
        current_period_end: T1,
      },
    ],
  },
  cancel_at_period_end: false,
  cancel_at: null,
  latest_invoice: 'in_1',
  schedule: null,
  pending_update: null,
  metadata: { workspaceId: 'w1', checkoutId: 'c1' },
  ...over,
});

describe('toForm', () => {
  it('writes nested values the way Stripe reads them and leaves out empty ones', () => {
    expect(toForm({ a: { b: 1, c: null }, d: [{ e: true }, { e: false }], f: undefined })).toEqual({
      'a[b]': '1',
      'd[0][e]': 'true',
      'd[1][e]': 'false',
    });
  });
});

describe('stripe adapter', () => {
  const answer = {
    id: 'cs_1',
    url: 'https://checkout.stripe.test/cs_1',
    status: 'open',
    payment_status: 'unpaid',
    created: T0,
  };
  const input = {
    lines: [
      { priceId: 'price_plan', quantity: 1 },
      { priceId: 'price_seat', quantity: 0 },
    ],
    ref: { workspaceId: 'w1', checkoutId: 'c1' },
    successUrl: 'https://app.test/ok',
    cancelUrl: 'https://app.test/back',
    expiresAt: new Date(T1 * 1000),
    customerId: null,
  };

  it('opens a subscription checkout with tax, our ids and an idempotency key', async () => {
    const { client, sent } = http(answer);
    const res = await payments.createCheckout(client, 'key-1', { ...input, mode: 'SUBSCRIPTION' });
    expect(res).toMatchObject({ id: 'cs_1', status: 'OPEN', paid: false });
    expect(sent[0]!.headers).toEqual({ 'Idempotency-Key': 'key-1' });
    expect(sent[0]!.form).toMatchObject({
      mode: 'subscription',
      'line_items[0][price]': 'price_plan',
      'automatic_tax[enabled]': 'true',
      'subscription_data[metadata][workspaceId]': 'w1',
      client_reference_id: 'c1',
    });
    // No line for add-ons that were not chosen.
    expect(Object.keys(sent[0]!.form!).some((k) => k.startsWith('line_items[1]'))).toBe(false);
  });

  it('opens a pack checkout as a one-off payment with an invoice', async () => {
    const { client, sent } = http(answer);
    await payments.createCheckout(client, 'key-2', {
      ...input,
      mode: 'PACK',
      customerId: 'cus_1',
    });
    expect(sent[0]!.form).toMatchObject({
      mode: 'payment',
      customer: 'cus_1',
      'invoice_creation[enabled]': 'true',
      'payment_intent_data[metadata][checkoutId]': 'c1',
    });
  });

  it.each([
    ['active', 'ACTIVE'],
    ['past_due', 'PAST_DUE'],
    ['unpaid', 'UNPAID'],
    ['incomplete', 'INCOMPLETE'],
    ['incomplete_expired', 'CANCELED'],
    ['canceled', 'CANCELED'],
  ])('reads subscription status %s as %s', async (status, expected) => {
    const { client } = http(subscription({ status }));
    const s = await payments.getSubscription(client, 'sub_1');
    expect(s).toMatchObject({
      status: expected,
      customerId: 'cus_1',
      periodEnd: new Date(T1 * 1000),
      cancelAt: null,
      hasPendingUpdate: false,
      ref: { workspaceId: 'w1', checkoutId: 'c1' },
    });
  });

  it('reads a cancellation at period end, and refuses a status it does not know', async () => {
    const { client } = http(
      subscription({ cancel_at_period_end: true }),
      subscription({ status: 'new' }),
    );
    expect((await payments.getSubscription(client, 'sub_1')).cancelAt).toEqual(new Date(T1 * 1000));
    await expect(payments.getSubscription(client, 'sub_1')).rejects.toThrow();
  });

  it('applies an upgrade only when it is paid, at the previewed price', async () => {
    const { client, sent } = http(subscription({ pending_update: { expires_at: T1 } }));
    const res = await payments.changeNow(client, 'key-3', {
      subscriptionId: 'sub_1',
      items: [{ itemId: 'si_1', priceId: 'price_growth', quantity: 1 }],
      pricedAt: T0 + 5,
    });
    expect(res.hasPendingUpdate).toBe(true);
    expect(sent[0]).toMatchObject({ method: 'POST', path: '/v1/subscriptions/sub_1' });
    expect(sent[0]!.form).toMatchObject({
      payment_behavior: 'pending_if_incomplete',
      proration_date: String(T0 + 5),
      'items[0][id]': 'si_1',
      'items[0][price]': 'price_growth',
    });
  });

  it('plans a downgrade in two steps and sends the running phase again', async () => {
    const { client: read } = http(subscription());
    const s = await payments.getSubscription(read, 'sub_1');
    const { client, sent } = http({ id: 'sub_sched_1' }, { id: 'sub_sched_1' });
    const id = await payments.changeAtPeriodEnd(client, 'key-4', {
      subscription: s,
      lines: [{ priceId: 'price_starter', quantity: 1 }],
      yearly: false,
    });
    expect(id).toBe('sub_sched_1');
    expect(sent.map((r) => r.headers!['Idempotency-Key'])).toEqual(['key-4_create', 'key-4_plan']);
    expect(sent[0]!.form).toEqual({ from_subscription: 'sub_1' });
    expect(sent[1]!.form).toMatchObject({
      end_behavior: 'release',
      'phases[0][items][0][price]': 'price_plan',
      'phases[0][end_date]': String(T1),
      'phases[1][items][0][price]': 'price_starter',
      'phases[1][duration][interval]': 'month',
    });
  });

  it('reads an invoice: why it exists, its lines and what is prorated', async () => {
    const line = (price: string, proration: boolean) => ({
      amount: 100,
      quantity: 1,
      period: { start: T0, end: T1 },
      pricing: { price_details: { price } },
      parent: { subscription_item_details: { proration } },
    });
    const { client } = http({
      id: 'in_1',
      customer: 'cus_1',
      status: 'paid',
      billing_reason: 'subscription_cycle',
      amount_paid: 200,
      amount_due: 200,
      currency: 'usd',
      created: T0,
      parent: { subscription_details: { subscription: 'sub_1', metadata: { workspaceId: 'w1' } } },
      lines: { data: [line('p1', false), line('p2', true)] },
    });
    const i = await payments.getInvoice(client, 'in_1');
    expect(i).toMatchObject({
      status: 'PAID',
      reason: 'CYCLE',
      subscriptionId: 'sub_1',
      currency: 'USD',
      ref: { workspaceId: 'w1', checkoutId: null },
    });
    expect(i.lines.map((l) => [l.priceId, l.proration])).toEqual([
      ['p1', false],
      ['p2', true],
    ]);
  });
});
