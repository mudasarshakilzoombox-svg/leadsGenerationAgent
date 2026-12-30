import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CREDIT_PACKS, PLANS } from '../../../../../platform/billing/plans.js';
import type { ProviderHttpResponse, ProviderRequest, ProviderTransport } from '../../transport.js';

// A small stateful Stripe for INTEGRATIONS_MODE=fake (ADR-0069): the endpoints our adapter calls,
// answering in Stripe's shapes, plus what a customer does on its pages (pay, decline, cancel) and
// what time does (renewals). It holds no real data. The state is one JSON file shared by the api,
// the worker and its CLI; without a directory it lives in memory (tests).

/** The fake's webhook secret: fake mode only, never a real endpoint's. */
export const FAKE_STRIPE_WEBHOOK_SECRET = 'fake_stripe_webhook_secret';

type Obj = Record<string, unknown>;
interface Item {
  id: string;
  price: string;
  quantity: number;
}
interface FakeSubscription {
  id: string;
  customer: string;
  status: 'active' | 'past_due' | 'canceled' | 'incomplete';
  items: Item[];
  start: number;
  end: number;
  cancelAtPeriodEnd: boolean;
  endedAt: number | null;
  latestInvoice: string | null;
  schedule: string | null;
  pending: Item[] | null;
  metadata: Record<string, string>;
}
interface FakeInvoice {
  id: string;
  customer: string;
  subscription: string | null;
  status: 'open' | 'paid' | 'void';
  reason: string;
  amount: number;
  created: number;
  attempts: number;
  lines: Array<{
    price: string;
    amount: number;
    quantity: number;
    start: number;
    end: number;
    proration: boolean;
  }>;
}
interface FakeSession {
  id: string;
  mode: 'payment' | 'subscription';
  status: 'open' | 'complete' | 'expired';
  paid: boolean;
  lines: Array<{ price: string; quantity: number }>;
  customer: string | null;
  subscription: string | null;
  payment: string | null;
  amount: number;
  created: number;
  expiresAt: number;
  successUrl: string;
  cancelUrl: string;
  ref: string;
  metadata: Record<string, string>;
}
interface FakeCharge {
  id: string;
  payment: string;
  customer: string | null;
  amount: number;
  refunded: number;
}
interface State {
  customers: Record<string, { card: 'ok' | 'fail' }>;
  sessions: Record<string, FakeSession>;
  subscriptions: Record<string, FakeSubscription>;
  invoices: Record<string, FakeInvoice>;
  charges: Record<string, FakeCharge>;
  schedules: Record<string, { subscription: string; next: Item[] | null }>;
  portals: Record<string, { customer: string; returnUrl: string }>;
  /** Idempotency-Key → the first answer. */
  answers: Record<string, { request: string; status: number; body: unknown }>;
  /** Events waiting to be delivered. */
  events: FakeStripeEvent[];
}

export interface FakeStripeEvent {
  id: string;
  type: string;
  created: number;
  data: { object: Obj };
}

const EMPTY = (): State => ({
  customers: {},
  sessions: {},
  subscriptions: {},
  invoices: {},
  charges: {},
  schedules: {},
  portals: {},
  answers: {},
  events: [],
});

const newId = (prefix: string) => `${prefix}_fake_${randomBytes(9).toString('hex')}`;

class FakeStripeError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Cents and billing interval of a `fakePriceMap` id. */
function priceOf(id: string): { amount: number; months: number } {
  const pack = /^price_fake_pack_(.+)$/.exec(id)?.[1];
  if (pack && pack in CREDIT_PACKS) {
    return { amount: CREDIT_PACKS[pack as keyof typeof CREDIT_PACKS].price, months: 0 };
  }
  const m = /^price_fake_(plan|seat|mailbox)_(starter|growth|agency)_(MONTHLY|ANNUAL)$/.exec(id);
  if (!m) throw new FakeStripeError(400, `No such price: '${id}'`);
  const plan = PLANS[m[2] as 'starter' | 'growth' | 'agency'];
  const months = m[3] === 'ANNUAL' ? 12 : 1;
  const monthly =
    m[1] === 'plan'
      ? months === 12
        ? plan.prices.annualPerMonth
        : plan.prices.monthly
      : plan.addOns[m[1] as 'seat' | 'mailbox'];
  return { amount: monthly * months, months };
}

function plusMonths(seconds: number, months: number): number {
  const d = new Date(seconds * 1000);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months + 1, 0));
  const day = Math.min(d.getUTCDate(), last.getUTCDate());
  d.setUTCFullYear(last.getUTCFullYear(), last.getUTCMonth(), day);
  return Math.floor(d.getTime() / 1000);
}

/** `items[0][price]=x` → `{items: {0: {price: 'x'}}}`. */
function unform(form: Readonly<Record<string, string>>): Obj {
  const out: Obj = {};
  for (const [name, value] of Object.entries(form)) {
    const path = name.replaceAll(']', '').split('[');
    let at = out;
    for (const key of path.slice(0, -1)) at = (at[key] ??= {}) as Obj;
    at[path.at(-1)!] = value;
  }
  return out;
}
const rows = (v: unknown) => Object.values((v ?? {}) as Record<string, Record<string, string>>);

export class FakeStripe implements ProviderTransport {
  private memory: State = EMPTY();
  /** Tests move this forward to live through months. */
  now: () => Date = () => new Date();

  constructor(private readonly dir?: string) {}

  // ---------------------------------------------------------------- the HTTP API

  async send(request: ProviderRequest): Promise<ProviderHttpResponse> {
    const url = new URL(request.url);
    const key = request.headers?.['Idempotency-Key'];
    const form = request.form ?? {};
    const answer = await this.change((s) => {
      if (!request.headers?.authorization?.startsWith('Bearer ')) {
        return error(401, 'Invalid API Key provided');
      }
      const signature = JSON.stringify([request.method, url.pathname, form]);
      const known = key ? s.answers[key] : undefined;
      if (known) {
        return known.request === signature
          ? known
          : error(400, 'Keys for idempotent requests can only be used with the same parameters');
      }
      let result: { status: number; body: unknown };
      try {
        const body = this.route(s, request.method, url, unform(form));
        result = { status: 200, body };
      } catch (e) {
        if (!(e instanceof FakeStripeError)) throw e;
        result = error(e.status, e.message);
      }
      if (key) s.answers[key] = { request: signature, ...result };
      return result;
    });
    return { status: answer.status, header: () => null, body: answer.body };
  }

  private route(s: State, method: string, url: URL, form: Obj): unknown {
    const [, , a, b, c] = url.pathname.split('/');
    const q = url.searchParams;
    if (a === 'balance') return { object: 'balance' };
    if (a === 'checkout') {
      const sid = url.pathname.split('/')[4];
      if (method === 'POST' && !sid) return this.newSession(s, form);
      if (!sid) {
        const found = Object.values(s.sessions).filter(
          (x) => x.payment !== null && x.payment === q.get('payment_intent'),
        );
        return { data: found.map(sessionView) };
      }
      const session = must(s.sessions[sid], sid);
      this.expireIfDue(session);
      if (method === 'POST') {
        if (session.status !== 'open') {
          throw new FakeStripeError(400, 'Only Checkout Sessions with a status in ["open"]');
        }
        session.status = 'expired';
        this.emit(s, 'checkout.session.expired', sessionView(session));
      }
      return sessionView(session);
    }
    if (a === 'billing_portal') {
      const customer = String(form.customer);
      must(s.customers[customer], customer);
      const id = newId('bps');
      const returnUrl = String(form.return_url);
      s.portals[id] = { customer, returnUrl };
      return { id, url: `${new URL(returnUrl).origin}/api/v1/billing/fake/portal/${id}` };
    }
    if (a === 'subscriptions') {
      const sub = must(s.subscriptions[b!], b!);
      if (method === 'DELETE') this.end(s, sub);
      else if (method === 'POST') this.update(s, sub, form);
      return subscriptionView(sub);
    }
    if (a === 'invoices') {
      if (b === 'create_preview') {
        const sub = must(s.subscriptions[String(form.subscription)], String(form.subscription));
        const details = form.subscription_details as Obj;
        const next = this.nextItems(sub, details.items);
        return invoiceView(s, this.changeInvoice(sub, next, Number(details.proration_date)));
      }
      if (b) return invoiceView(s, must(s.invoices[b], b));
      const list = Object.values(s.invoices)
        .filter((i) => i.subscription === q.get('subscription') && i.status === q.get('status'))
        .sort((x, y) => y.created - x.created || (x.id < y.id ? 1 : -1));
      return { data: list.slice(0, Number(q.get('limit') ?? 10)).map((i) => invoiceView(s, i)) };
    }
    if (a === 'charges') return chargeView(must(s.charges[b!], b!));
    if (a === 'subscription_schedules') {
      if (!b) {
        const sub = must(
          s.subscriptions[String(form.from_subscription)],
          String(form.from_subscription),
        );
        if (sub.schedule) throw new FakeStripeError(400, 'Already attached to a schedule');
        const id = newId('sub_sched');
        s.schedules[id] = { subscription: sub.id, next: null };
        sub.schedule = id;
        return { id };
      }
      const schedule = must(s.schedules[b], b);
      if (c === 'release') {
        const sub = s.subscriptions[schedule.subscription];
        if (sub?.schedule === b) sub.schedule = null;
        delete s.schedules[b];
      } else {
        const next = rows(form.phases)[1] as unknown as Obj;
        schedule.next = rows(next.items).map((i) => ({
          id: newId('si'),
          price: i.price!,
          quantity: Number(i.quantity),
        }));
      }
      return { id: b };
    }
    throw new FakeStripeError(404, `Unrecognized request URL (${method}: ${url.pathname})`);
  }

  private newSession(s: State, form: Obj): Obj {
    const lines = rows(form.line_items).map((l) => ({
      price: l.price!,
      quantity: Number(l.quantity),
    }));
    const customer = typeof form.customer === 'string' ? form.customer : null;
    if (customer) must(s.customers[customer], customer);
    const session: FakeSession = {
      id: newId('cs'),
      mode: form.mode === 'payment' ? 'payment' : 'subscription',
      status: 'open',
      paid: false,
      lines,
      customer,
      subscription: null,
      payment: null,
      amount: lines.reduce((n, l) => n + priceOf(l.price).amount * l.quantity, 0),
      created: this.seconds(),
      expiresAt: Number(form.expires_at),
      successUrl: String(form.success_url),
      cancelUrl: String(form.cancel_url),
      ref: String(form.client_reference_id),
      metadata: form.metadata as Record<string, string>,
    };
    s.sessions[session.id] = session;
    return sessionView(session);
  }

  private update(s: State, sub: FakeSubscription, form: Obj): void {
    if (sub.status === 'canceled') throw new FakeStripeError(400, 'No such running subscription');
    if (form.cancel_at_period_end !== undefined) {
      if (sub.schedule) throw new FakeStripeError(400, 'Managed by a subscription schedule');
      sub.cancelAtPeriodEnd = form.cancel_at_period_end === 'true';
    }
    if (form.items) {
      const next = this.nextItems(sub, form.items);
      const invoice = this.changeInvoice(sub, next, Number(form.proration_date));
      s.invoices[invoice.id] = invoice;
      sub.latestInvoice = invoice.id;
      if (invoice.amount > 0 && s.customers[sub.customer]!.card === 'fail') {
        // `pending_if_incomplete`: nothing changes until this invoice is paid.
        invoice.attempts = 1;
        sub.pending = next;
        this.emit(s, 'invoice.payment_failed', invoiceView(s, invoice));
      } else {
        this.settle(s, invoice);
        this.applyItems(sub, next);
        this.emit(s, 'invoice.paid', invoiceView(s, invoice));
      }
    }
    this.emit(s, 'customer.subscription.updated', subscriptionView(sub));
  }

  private nextItems(sub: FakeSubscription, change: unknown): Item[] {
    const next = sub.items.map((i) => ({ ...i }));
    for (const c of rows(change)) {
      const existing = c.id ? next.find((i) => i.id === c.id) : undefined;
      if (c.id && !existing) throw new FakeStripeError(400, `No such subscription item: ${c.id}`);
      const quantity = Number(c.quantity);
      if (existing) Object.assign(existing, { price: c.price, quantity });
      else next.push({ id: newId('si'), price: c.price!, quantity });
    }
    return next;
  }

  private interval(items: Item[]): number {
    return priceOf(items[0]!.price).months;
  }

  /** The invoice of an immediate change, with Stripe's prorations (or a new, full period). */
  private changeInvoice(sub: FakeSubscription, next: Item[], at: number): FakeInvoice {
    const restart = this.interval(next) !== this.interval(sub.items);
    const share = Math.max(0, Math.min(1, (sub.end - at) / (sub.end - sub.start)));
    const rest = { start: at, end: sub.end, proration: true };
    const full = { start: at, end: plusMonths(at, this.interval(next)), proration: false };
    const lines: FakeInvoice['lines'] = [];
    for (const i of next) {
      const old = sub.items.find((o) => o.id === i.id);
      const same = old?.price === i.price && old.quantity === i.quantity;
      if (same && !restart) continue;
      if (old && old.quantity > 0) {
        const amount = -Math.round(priceOf(old.price).amount * old.quantity * share);
        lines.push({ price: old.price, quantity: old.quantity, amount, ...rest });
      }
      if (i.quantity > 0) {
        const amount = priceOf(i.price).amount * i.quantity;
        lines.push(
          restart
            ? { price: i.price, quantity: i.quantity, amount, ...full }
            : { price: i.price, quantity: i.quantity, amount: Math.round(amount * share), ...rest },
        );
      }
    }
    const amount = Math.max(
      0,
      lines.reduce((n, l) => n + l.amount, 0),
    );
    return this.invoice(sub, 'subscription_update', lines, amount);
  }

  private invoice(
    sub: FakeSubscription,
    reason: string,
    lines: FakeInvoice['lines'],
    amount = lines.reduce((n, l) => n + l.amount, 0),
  ): FakeInvoice {
    return {
      id: newId('in'),
      customer: sub.customer,
      subscription: sub.id,
      status: 'open',
      reason,
      amount,
      created: this.seconds(),
      attempts: 0,
      lines,
    };
  }

  private periodInvoice(sub: FakeSubscription, reason: string): FakeInvoice {
    return this.invoice(
      sub,
      reason,
      sub.items
        .filter((i) => i.quantity > 0)
        .map((i) => ({
          price: i.price,
          quantity: i.quantity,
          amount: priceOf(i.price).amount * i.quantity,
          start: sub.start,
          end: sub.end,
          proration: false,
        })),
    );
  }

  private applyItems(sub: FakeSubscription, next: Item[]): void {
    if (this.interval(next) !== this.interval(sub.items)) {
      sub.start = this.seconds();
      sub.end = plusMonths(sub.start, this.interval(next));
    }
    sub.items = next;
    sub.pending = null;
  }

  private settle(s: State, invoice: FakeInvoice): void {
    invoice.status = 'paid';
    invoice.attempts += 1;
    const payment = newId('pi');
    const charge = newId('ch');
    s.charges[charge] = {
      id: charge,
      payment,
      customer: invoice.customer,
      amount: invoice.amount,
      refunded: 0,
    };
  }

  private end(s: State, sub: FakeSubscription): void {
    if (sub.status === 'canceled') throw new FakeStripeError(404, 'No such subscription');
    sub.status = 'canceled';
    sub.endedAt = this.seconds();
    sub.schedule = null;
    this.emit(s, 'customer.subscription.deleted', subscriptionView(sub));
  }

  // ---------------------------------------------------------------- customers and time

  /** What the fake payment page shows. */
  session(id: string): Promise<FakeSession | null> {
    return this.change((s) => {
      const session = s.sessions[id];
      if (session) this.expireIfDue(session);
      return session ? structuredClone(session) : null;
    });
  }

  /**
   * The customer finishes the payment page. `later` = a delayed method (the money comes with
   * `payLater`); `failing-card` pays now, but every later charge on it fails.
   */
  completeCheckout(id: string, how: 'pay' | 'later' | 'failing-card' = 'pay'): Promise<void> {
    return this.change((s) => {
      const session = must(s.sessions[id], id);
      this.expireIfDue(session);
      if (session.status !== 'open') throw new FakeStripeError(400, 'This page is closed');
      session.customer ??= newId('cus');
      s.customers[session.customer] = { card: how === 'failing-card' ? 'fail' : 'ok' };
      session.status = 'complete';
      if (session.mode === 'subscription') {
        const start = this.seconds();
        const sub: FakeSubscription = {
          id: newId('sub'),
          customer: session.customer,
          status: 'active',
          items: session.lines.map((l) => ({ id: newId('si'), ...l })),
          start,
          end: plusMonths(start, priceOf(session.lines[0]!.price).months),
          cancelAtPeriodEnd: false,
          endedAt: null,
          latestInvoice: null,
          schedule: null,
          pending: null,
          metadata: session.metadata,
        };
        const invoice = this.periodInvoice(sub, 'subscription_create');
        s.invoices[invoice.id] = invoice;
        sub.latestInvoice = invoice.id;
        s.subscriptions[sub.id] = sub;
        session.subscription = sub.id;
        this.settle(s, invoice);
        session.paid = true;
        this.emit(s, 'customer.subscription.created', subscriptionView(sub));
        this.emit(s, 'invoice.paid', invoiceView(s, invoice));
      } else {
        session.payment = newId('pi');
        if (how !== 'later') this.chargeSession(s, session);
      }
      this.emit(s, 'checkout.session.completed', sessionView(session));
    });
  }

  /** A delayed payment arrives, or not. */
  payLater(id: string, ok: boolean): Promise<void> {
    return this.change((s) => {
      const session = must(s.sessions[id], id);
      if (session.status !== 'complete' || session.paid) return;
      if (ok) this.chargeSession(s, session);
      this.emit(
        s,
        `checkout.session.async_payment_${ok ? 'succeeded' : 'failed'}`,
        sessionView(session),
      );
    });
  }

  private chargeSession(s: State, session: FakeSession): void {
    session.paid = true;
    const id = newId('ch');
    s.charges[id] = {
      id,
      payment: session.payment!,
      customer: session.customer,
      amount: session.amount,
      refunded: 0,
    };
  }

  /**
   * The paid period ends now: a cancelled plan ends, a scheduled change applies, and the next
   * period is charged (or fails, with a failing card).
   */
  renew(subscriptionId: string): Promise<void> {
    return this.change((s) => {
      const sub = must(s.subscriptions[subscriptionId], subscriptionId);
      if (sub.status === 'canceled') return;
      if (sub.cancelAtPeriodEnd) return this.end(s, sub);
      const next = sub.schedule ? s.schedules[sub.schedule]?.next : null;
      if (next) {
        sub.items = next;
        delete s.schedules[sub.schedule!];
        sub.schedule = null;
      }
      // At the period end when the clock is past it, else right now.
      sub.start = Math.min(sub.end, this.seconds());
      sub.end = plusMonths(sub.start, this.interval(sub.items));
      const invoice = this.periodInvoice(sub, 'subscription_cycle');
      s.invoices[invoice.id] = invoice;
      sub.latestInvoice = invoice.id;
      if (s.customers[sub.customer]!.card === 'fail') {
        invoice.attempts = 1;
        sub.status = 'past_due';
        this.emit(s, 'invoice.payment_failed', invoiceView(s, invoice));
      } else {
        this.settle(s, invoice);
        this.emit(s, 'invoice.paid', invoiceView(s, invoice));
      }
      this.emit(s, 'customer.subscription.updated', subscriptionView(sub));
    });
  }

  /** Sets the card; a working one also pays what is open. */
  setCard(customerId: string, card: 'ok' | 'fail'): Promise<void> {
    return this.change((s) => {
      must(s.customers[customerId], customerId).card = card;
      if (card === 'fail') return;
      for (const invoice of Object.values(s.invoices)) {
        const sub = invoice.subscription ? s.subscriptions[invoice.subscription] : undefined;
        if (invoice.customer !== customerId || invoice.status !== 'open' || !sub) continue;
        if (sub.status === 'canceled') continue;
        this.settle(s, invoice);
        if (sub.pending) this.applyItems(sub, sub.pending);
        sub.status = 'active';
        this.emit(s, 'invoice.paid', invoiceView(s, invoice));
        this.emit(s, 'customer.subscription.updated', subscriptionView(sub));
      }
    });
  }

  /** The customer's own cancel button (the portal), or the last failed retry (`now`). */
  cancel(subscriptionId: string, now = false): Promise<void> {
    return this.change((s) => {
      const sub = must(s.subscriptions[subscriptionId], subscriptionId);
      if (sub.status === 'canceled') return;
      if (now) return this.end(s, sub);
      sub.cancelAtPeriodEnd = true;
      this.emit(s, 'customer.subscription.updated', subscriptionView(sub));
    });
  }

  /** A refund made in the Stripe dashboard. */
  refund(paymentId: string, amount?: number): Promise<void> {
    return this.change((s) => {
      const charge = Object.values(s.charges).find((c) => c.payment === paymentId);
      if (!charge) throw new FakeStripeError(404, `No such payment: ${paymentId}`);
      charge.refunded = Math.min(charge.amount, charge.refunded + (amount ?? charge.amount));
      this.emit(s, 'charge.refunded', chargeView(charge));
    });
  }

  /** A bank disputes a payment. */
  dispute(paymentId: string): Promise<void> {
    return this.change((s) => {
      const charge = Object.values(s.charges).find((c) => c.payment === paymentId);
      if (!charge) throw new FakeStripeError(404, `No such payment: ${paymentId}`);
      const id = newId('dp');
      this.emit(s, 'charge.dispute.created', { id, charge: charge.id, payment_intent: paymentId });
    });
  }

  /** What the fake portal shows. */
  portal(id: string): Promise<{
    returnUrl: string;
    customer: string;
    card: string;
    subscription: Obj | null;
  } | null> {
    return this.change((s) => {
      const portal = s.portals[id];
      if (!portal) return null;
      const sub = Object.values(s.subscriptions).find(
        (x) => x.customer === portal.customer && x.status !== 'canceled',
      );
      return {
        ...portal,
        card: s.customers[portal.customer]!.card,
        subscription: sub ? subscriptionView(sub) : null,
      };
    });
  }

  /** What the fake invoice page shows. */
  invoicePage(id: string): Promise<{ amount: number; open: boolean; customer: string } | null> {
    return this.change((s) => {
      const invoice = s.invoices[id];
      return invoice
        ? { amount: invoice.amount, open: invoice.status === 'open', customer: invoice.customer }
        : null;
    });
  }

  /** Takes the events not delivered yet, oldest first. */
  takeEvents(): Promise<FakeStripeEvent[]> {
    return this.change((s) => s.events.splice(0));
  }

  // ---------------------------------------------------------------- internals

  private seconds(): number {
    return Math.floor(this.now().getTime() / 1000);
  }

  private expireIfDue(session: FakeSession): void {
    if (session.status === 'open' && session.expiresAt <= this.seconds())
      session.status = 'expired';
  }

  private emit(s: State, type: string, object: Obj): void {
    s.events.push({
      id: newId('evt'),
      type,
      created: this.seconds(),
      data: { object: structuredClone(object) },
    });
  }

  /** Reads, changes and writes the state, one process at a time. */
  private async change<T>(fn: (state: State) => T): Promise<T> {
    if (!this.dir) return fn(this.memory);
    mkdirSync(this.dir, { recursive: true });
    const file = join(this.dir, 'fake-stripe.json');
    const lock = join(this.dir, 'fake-stripe.lock');
    await acquire(lock);
    try {
      const state = { ...EMPTY(), ...read(file) };
      const result = fn(state);
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(state));
      renameSync(tmp, file);
      return result;
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
}

function read(file: string): Partial<State> {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Partial<State>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

/** `mkdir` is atomic; a lock left by a killed process is taken over after 10 seconds. */
async function acquire(lock: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    try {
      mkdirSync(lock);
      return;
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { recursive: true });
      } catch {
        // released meanwhile
      }
      await sleep(20);
    }
  }
  throw new Error('The fake Stripe state is locked');
}

function must<T>(value: T | undefined, id: string): T {
  if (value === undefined) throw new FakeStripeError(404, `No such object: '${id}'`);
  return value;
}

const error = (status: number, message: string) => ({ status, body: { error: { message } } });

function sessionView(s: FakeSession): Obj {
  return {
    id: s.id,
    object: 'checkout.session',
    mode: s.mode,
    status: s.status,
    payment_status: s.paid ? 'paid' : 'unpaid',
    url:
      s.status === 'open'
        ? `${new URL(s.successUrl).origin}/api/v1/billing/fake/checkout/${s.id}`
        : null,
    customer: s.customer,
    subscription: s.subscription,
    payment_intent: s.payment,
    amount_total: s.amount,
    currency: 'usd',
    created: s.created,
    client_reference_id: s.ref,
    metadata: s.metadata,
  };
}

function subscriptionView(s: FakeSubscription): Obj {
  return {
    id: s.id,
    object: 'subscription',
    customer: s.customer,
    status: s.status,
    items: {
      data: s.items.map((i) => ({
        id: i.id,
        price: { id: i.price },
        quantity: i.quantity,
        current_period_start: s.start,
        current_period_end: s.end,
      })),
    },
    cancel_at_period_end: s.cancelAtPeriodEnd,
    cancel_at: s.cancelAtPeriodEnd ? s.end : null,
    ended_at: s.endedAt,
    latest_invoice: s.latestInvoice,
    schedule: s.schedule,
    pending_update: s.pending ? { expires_at: s.end } : null,
    metadata: s.metadata,
  };
}

function invoiceView(s: State, i: FakeInvoice): Obj {
  const sub = i.subscription ? s.subscriptions[i.subscription] : undefined;
  const origin = Object.values(s.sessions)[0]?.successUrl ?? 'http://localhost:3000';
  return {
    id: i.id,
    object: 'invoice',
    customer: i.customer,
    status: i.status,
    billing_reason: i.reason,
    amount_paid: i.status === 'paid' ? i.amount : 0,
    amount_due: i.amount,
    currency: 'usd',
    created: i.created,
    attempt_count: i.attempts,
    hosted_invoice_url: `${new URL(origin).origin}/api/v1/billing/fake/invoice/${i.id}`,
    parent: {
      subscription_details: { subscription: i.subscription, metadata: sub?.metadata ?? {} },
    },
    lines: {
      data: i.lines.map((l) => ({
        amount: l.amount,
        quantity: l.quantity,
        period: { start: l.start, end: l.end },
        pricing: { price_details: { price: l.price } },
        parent: { subscription_item_details: { proration: l.proration } },
      })),
    },
  };
}

function chargeView(c: FakeCharge): Obj {
  return {
    id: c.id,
    object: 'charge',
    payment_intent: c.payment,
    customer: c.customer,
    currency: 'usd',
    amount: c.amount,
    amount_refunded: c.refunded,
    refunded: c.refunded >= c.amount,
  };
}
