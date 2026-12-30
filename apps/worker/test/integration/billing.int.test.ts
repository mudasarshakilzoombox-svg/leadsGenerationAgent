import { randomBytes } from 'node:crypto';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import type { PlanChoice } from '@lga/contracts';
import {
  BillingLifecycle,
  BillingQueries,
  BillingService,
  BillingUpkeep,
  BillingWebhooks,
  CreditsService,
  FAKE_STRIPE_WEBHOOK_SECRET,
  type FakeStripe,
  FakeStripeDelivery,
  loadWorkerEnv,
  EntitlementService,
  PrismaService,
  signStripePayload,
  syncCatalogs,
  type WorkspaceAccess,
  WorkspaceAccessService,
} from '@lga/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const meta = { requestId: 'billing-test' };
const starter: PlanChoice = {
  planKey: 'starter',
  interval: 'MONTHLY',
  extraSeats: 0,
  extraMailboxes: 0,
};

/**
 * Payments end to end against the fake Stripe on real PostgreSQL (BIL-01 to BIL-06, ADR-0069).
 * The clock is moved, so months of a plan's life pass; webhooks go through the real receiver.
 */
describe('billing', () => {
  let mod: TestingModule;
  let prisma: PrismaService;
  let billing: BillingService;
  let queries: BillingQueries;
  let webhooks: BillingWebhooks;
  let upkeep: BillingUpkeep;
  let delivery: FakeStripeDelivery;
  let credits: CreditsService;
  const suffix = randomBytes(4).toString('hex');
  const workspaces: string[] = [];
  const users: string[] = [];
  const startedAt = Date.now();
  let n = 0;

  const clock = (iso: string | number | Date) => vi.setSystemTime(new Date(iso));
  const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

  beforeAll(async () => {
    const env = loadWorkerEnv(process.env);
    mod = await Test.createTestingModule({
      imports: [WorkerModule.forRoot(env, { healthServer: false })],
    }).compile();
    prisma = mod.get(PrismaService);
    await syncCatalogs(prisma);
    billing = mod.get(BillingService);
    queries = mod.get(BillingQueries);
    webhooks = mod.get(BillingWebhooks);
    upkeep = mod.get(BillingUpkeep);
    delivery = mod.get(FakeStripeDelivery);
    credits = mod.get(CreditsService);
  });

  beforeEach(() => {
    // Only the clock: timers and the database driver keep running.
    vi.useFakeTimers({ toFake: ['Date'], now: startedAt });
  });

  afterAll(async () => {
    vi.useRealTimers();
    await prisma.webhookEvent.deleteMany({ where: { workspaceId: { in: workspaces } } });
    await prisma.billingArchive.deleteMany({ where: { formerWorkspaceId: { in: workspaces } } });
    await prisma.workspace.deleteMany({ where: { id: { in: workspaces } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    await mod.close();
  });

  async function owner(): Promise<WorkspaceAccess> {
    const key = `bill-${++n}-${suffix}`;
    const email = `${key}@fixture.test`;
    const user = await prisma.user.create({
      data: { email, emailNormalized: email, name: 'Sam Lee', emailVerifiedAt: new Date() },
    });
    users.push(user.id);
    const ws = await prisma.workspace.create({
      data: {
        name: key,
        slug: key,
        planKey: 'trial',
        status: 'TRIALING',
        trialEndsAt: new Date(Date.now() + 14 * DAY),
        members: { create: { userId: user.id, roleKey: 'OWNER' } },
      },
    });
    workspaces.push(ws.id);
    return access(ws.id, user.id);
  }
  const access = (workspaceId: string, userId: string) =>
    new WorkspaceAccessService(prisma).forUser(userId, workspaceId);
  const again = (a: WorkspaceAccess) => access(a.workspaceId, a.userId);

  /** Processes stored webhooks, like the worker's `webhooks` queue. */
  async function work(order: 'asc' | 'desc' = 'asc'): Promise<void> {
    const rows = await prisma.webhookEvent.findMany({
      where: { provider: 'stripe', status: { in: ['RECEIVED', 'FAILED'] } },
      orderBy: { id: order },
      select: { id: true },
    });
    for (const { id } of rows) await webhooks.process(id);
  }
  async function stripe(act: (s: FakeStripe) => Promise<unknown>): Promise<void> {
    await delivery.run(act);
    await work();
  }
  const sessionOf = (url: string) => url.split('/').at(-1)!;
  async function subscribe(a: WorkspaceAccess, choice: PlanChoice = starter): Promise<void> {
    const { url } = await billing.startCheckout(a, { kind: 'SUBSCRIPTION', ...choice }, meta);
    await stripe((s) => s.completeCheckout(sessionOf(url)));
  }
  const row = (a: WorkspaceAccess) =>
    prisma.subscription.findUniqueOrThrow({ where: { workspaceId: a.workspaceId } });
  const state = (a: WorkspaceAccess) => queries.state(a.workspaceId);
  async function balance(a: WorkspaceAccess): Promise<number> {
    const live = await prisma.creditGrant.findMany({
      where: { workspaceId: a.workspaceId, expiresAt: { gt: new Date() } },
    });
    return live.reduce((sum, g) => sum + Number(g.remainingMillicredits), 0) / 1000;
  }
  const notices = async (a: WorkspaceAccess) =>
    (
      await prisma.notification.findMany({
        where: { workspaceId: a.workspaceId },
        orderBy: { id: 'asc' },
        select: { type: true },
      })
    ).map((x) => x.type);
  async function change(a: WorkspaceAccess, to: PlanChoice) {
    const p = await billing.previewChange(a, to);
    const result = await billing.changePlan(a, { ...to, pricedAt: p.pricedAt }, meta);
    await stripe(() => Promise.resolve());
    return { p, result };
  }

  it('lives a whole life: pay, renew, upgrade, pack, fail, recover, downgrade, refund, cancel, return', async () => {
    let a = await owner();
    await subscribe(a);
    a = await again(a);
    expect(await state(a)).toMatchObject({
      workspaceStatus: 'ACTIVE',
      planKey: 'starter',
      subscription: { status: 'ACTIVE', selfService: true, cancelAt: null, pendingChange: null },
    });
    expect(await balance(a)).toBe(2000);

    // Renewal: new credits, and the old ones do not pile up.
    clock((await row(a)).currentPeriodEnd!.getTime() + HOUR);
    await stripe(async (s) => s.renew((await row(a)).externalSubscriptionId!));
    expect(await balance(a)).toBe(2000);

    // Upgrade in mid-period: paid now, and the difference for the rest of the month is added.
    const r = await row(a);
    clock((r.currentPeriodStart!.getTime() + r.currentPeriodEnd!.getTime()) / 2);
    const up = await change(a, { ...starter, planKey: 'growth' });
    expect(up.p).toMatchObject({ when: 'NOW', creditsNow: 3000, overLimits: [] });
    expect(up.p.dueNowMinor).toBeGreaterThan(0);
    expect(up.result.result).toBe('CHANGED');
    expect(await balance(a)).toBe(5000);
    expect((await state(a)).planKey).toBe('growth');

    // A credit pack.
    const pack = await billing.startCheckout(
      await again(a),
      { kind: 'PACK', packKey: 'pack_1k' },
      meta,
    );
    await stripe((s) => s.completeCheckout(sessionOf(pack.url)));
    expect(await balance(a)).toBe(6000);

    // The next renewal fails: 7 days of grace in which everything works.
    await delivery.stripe.setCard((await row(a)).externalCustomerId!, 'fail');
    clock((await row(a)).currentPeriodEnd!.getTime() + HOUR);
    await stripe(async (s) => s.renew((await row(a)).externalSubscriptionId!));
    let now = await state(a);
    expect(now).toMatchObject({
      workspaceStatus: 'PAST_DUE',
      subscription: { graceOver: false },
    });
    expect(await notices(a)).toContain('billing.payment_failed');
    const reserve = (key: string) =>
      credits.reserve({
        workspaceId: a.workspaceId,
        action: 'AI_DRAFT',
        idempotencyKey: `${key}-${a.workspaceId}`,
      });
    expect(await reserve('grace')).toMatchObject({ ok: true });
    pass(7 * DAY + HOUR);
    now = await state(a);
    expect(now.subscription?.graceOver).toBe(true);
    expect(await reserve('over')).toMatchObject({ ok: false, reason: 'SPENDING_BLOCKED' });
    await upkeep.trialExpiry();
    expect(await notices(a)).toContain('billing.sending_paused');

    // Paid: active again with the month's credits.
    await stripe(async (s) => s.setCard((await row(a)).externalCustomerId!, 'ok'));
    expect((await state(a)).workspaceStatus).toBe('ACTIVE');
    expect(await notices(a)).toContain('billing.payment_recovered');
    expect(await balance(a)).toBeGreaterThanOrEqual(8999);

    // Downgrade: at period end, and it can be undone.
    a = await again(a);
    const down = await change(a, starter);
    expect(down.p).toMatchObject({ when: 'PERIOD_END', dueNowMinor: 0, creditsNow: 0 });
    expect((await state(a)).subscription?.pendingChange?.planKey).toBe('starter');
    await billing.undoChange(a, meta);
    expect((await state(a)).subscription?.pendingChange).toBeNull();
    pass(5_000);
    await change(a, starter);
    expect((await state(a)).planKey).toBe('growth');
    clock((await row(a)).currentPeriodEnd!.getTime() + HOUR);
    await stripe(async (s) => s.renew((await row(a)).externalSubscriptionId!));
    expect(await state(a)).toMatchObject({
      planKey: 'starter',
      subscription: { pendingChange: null },
    });

    // The pack is refunded: its remaining credits go, the plan's stay.
    const before = await balance(a);
    const paid = await prisma.billingCheckout.findFirstOrThrow({
      where: { workspaceId: a.workspaceId, kind: 'PACK' },
    });
    await stripe((s) => s.refund(paid.externalPaymentRef!));
    expect(await balance(a)).toBe(2000);
    expect(before).toBeGreaterThan(2000);

    // Cancel: works until the period end, then read-only.
    await stripe(async (s) => s.cancel((await row(a)).externalSubscriptionId!));
    expect(await state(a)).toMatchObject({ workspaceStatus: 'ACTIVE', readOnly: null });
    expect((await state(a)).subscription?.cancelAt).not.toBeNull();
    clock((await row(a)).currentPeriodEnd!.getTime() + HOUR);
    await stripe(async (s) => s.renew((await row(a)).externalSubscriptionId!));
    expect(await state(a)).toMatchObject({
      workspaceStatus: 'READ_ONLY',
      readOnly: { reason: 'CANCELED' },
    });
    expect(await notices(a)).toContain('billing.plan_ended');
    expect(await reserve('ended')).toMatchObject({ ok: false, reason: 'SPENDING_BLOCKED' });

    // And back.
    await subscribe(await again(a), { ...starter, planKey: 'growth' });
    expect(await state(a)).toMatchObject({
      workspaceStatus: 'ACTIVE',
      planKey: 'growth',
      readOnly: null,
    });
  });

  it('gives the same result for repeated, reversed and parallel events', async () => {
    const a = await owner();
    const { url } = await billing.startCheckout(a, { kind: 'SUBSCRIPTION', ...starter }, meta);
    const s = delivery.stripe;
    await s.completeCheckout(sessionOf(url));
    const events = await s.takeEvents();
    const send = (e: (typeof events)[number]) => {
      const body = JSON.stringify(e);
      return webhooks.receive(
        Buffer.from(body),
        signStripePayload(body, FAKE_STRIPE_WEBHOOK_SECRET),
      );
    };
    for (const e of [...events].reverse()) await send(e);
    await Promise.all(events.map(send));
    const rows = await prisma.webhookEvent.findMany({
      where: { externalId: { in: events.map((e) => e.id) } },
    });
    expect(rows).toHaveLength(events.length);
    await Promise.all(rows.flatMap((r) => [webhooks.process(r.id), webhooks.process(r.id)]));
    await work('desc');
    await prisma.webhookEvent.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { status: 'RECEIVED' },
    });
    await work('desc');
    expect(await balance(a)).toBe(2000);
    expect(
      await prisma.creditGrant.count({ where: { workspaceId: a.workspaceId, source: 'PLAN' } }),
    ).toBe(1);
    expect((await notices(a)).filter((t) => t === 'billing.plan_changed')).toHaveLength(0);
  });

  it('refuses forged and old signatures, and believes nothing an event says', async () => {
    const a = await owner();
    await subscribe(a);
    const b = await owner();
    const sub = await row(a);
    const event = (data: object) =>
      JSON.stringify({
        id: `evt_${randomBytes(6).toString('hex')}`,
        type: 'customer.subscription.updated',
        created: 1,
        data: { object: data },
      });
    const forged = event({ id: sub.externalSubscriptionId, object: 'subscription' });
    expect(await webhooks.receive(Buffer.from(forged), undefined)).toBe('invalid_signature');
    expect(
      await webhooks.receive(Buffer.from(forged), signStripePayload(forged, 'another-secret')),
    ).toBe('invalid_signature');
    expect(
      await webhooks.receive(
        Buffer.from(forged),
        signStripePayload(forged, FAKE_STRIPE_WEBHOOK_SECRET, new Date(Date.now() - 301_000)),
      ),
    ).toBe('invalid_signature');

    // Signed, but claiming A's plan is cancelled and belongs to B.
    const lie = event({
      id: sub.externalSubscriptionId,
      object: 'subscription',
      status: 'canceled',
      customer: 'cus_x',
      metadata: { workspaceId: b.workspaceId, checkoutId: randomBytes(4).toString('hex') },
    });
    expect(
      await webhooks.receive(Buffer.from(lie), signStripePayload(lie, FAKE_STRIPE_WEBHOOK_SECRET)),
    ).toBe('accepted');
    await work();
    expect((await state(a)).workspaceStatus).toBe('ACTIVE');
    expect(await state(b)).toMatchObject({ workspaceStatus: 'TRIALING', subscription: null });
  });

  it('stops a second plan for one workspace and closes older payment pages', async () => {
    const a = await owner();
    const first = await billing.startCheckout(a, { kind: 'SUBSCRIPTION', ...starter }, meta);
    pass(60_000);
    const second = await billing.startCheckout(a, { kind: 'SUBSCRIPTION', ...starter }, meta);
    expect((await delivery.stripe.session(sessionOf(first.url)))?.status).toBe('expired');
    // Two at the same moment: only one page is opened.
    const b = await owner();
    const both = await Promise.allSettled([
      billing.startCheckout(b, { kind: 'SUBSCRIPTION', ...starter }, meta),
      billing.startCheckout(b, { kind: 'SUBSCRIPTION', ...starter }, meta),
    ]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);

    await stripe((s) => s.completeCheckout(sessionOf(second.url)));
    const kept = (await row(a)).externalSubscriptionId;
    // A second subscription that slipped through all the same (another page paid elsewhere).
    const paid = await prisma.billingCheckout.findFirstOrThrow({
      where: { workspaceId: a.workspaceId, status: 'COMPLETED' },
    });
    const extra = await prisma.billingCheckout.create({
      data: {
        workspaceId: a.workspaceId,
        provider: 'STRIPE',
        kind: 'SUBSCRIPTION',
        planKey: 'starter',
        billingInterval: 'MONTHLY',
        extraSeats: 0,
        extraMailboxes: 0,
        priceMapVersion: paid.priceMapVersion,
        createdByUserId: a.userId,
        expiresAt: new Date(Date.now() + HOUR),
      },
    });
    const { value: session } = await makeSession(a.workspaceId, extra.id);
    await prisma.billingCheckout.update({
      where: { id: extra.id },
      data: { externalSessionId: session },
    });
    await stripe((s) => s.completeCheckout(session));
    expect((await row(a)).externalSubscriptionId).toBe(kept);
    expect(await balance(a)).toBe(2000);
    const after = await prisma.billingCheckout.findUniqueOrThrow({ where: { id: extra.id } });
    expect(after.status).toBe('FAILED');
    expect((await state(a)).workspaceStatus).toBe('ACTIVE');
  });

  /** A payment page made at the fake Stripe directly, past our own checks. */
  async function makeSession(workspaceId: string, checkoutId: string): Promise<{ value: string }> {
    const answer = await delivery.stripe.send({
      method: 'POST',
      url: 'https://api.stripe.com/v1/checkout/sessions',
      headers: { authorization: 'Bearer test' },
      form: {
        mode: 'subscription',
        'line_items[0][price]': 'price_fake_plan_starter_MONTHLY',
        'line_items[0][quantity]': '1',
        client_reference_id: checkoutId,
        success_url: 'http://localhost:3300/x',
        cancel_url: 'http://localhost:3300/x',
        expires_at: String(Math.floor(Date.now() / 1000) + 3600),
        'metadata[workspaceId]': workspaceId,
        'metadata[checkoutId]': checkoutId,
      },
      timeoutMs: 1000,
    });
    return { value: (answer.body as { id: string }).id };
  }

  it('keeps month ends and gives a yearly plan its credits every month', async () => {
    clock('2027-01-31T10:00:00Z');
    const a = await owner();
    await subscribe(a, { ...starter, interval: 'ANNUAL' });
    const start = (await row(a)).currentPeriodStart!;
    expect(start.toISOString()).toBe('2027-01-31T10:00:00.000Z');
    const grants = () =>
      prisma.creditGrant.findMany({
        where: { workspaceId: a.workspaceId, source: 'PLAN' },
        orderBy: { periodStart: 'asc' },
      });
    for (const [at, count, day] of [
      ['2027-02-20T00:00:00Z', 1, '2027-01-31'],
      ['2027-02-28T10:30:00Z', 2, '2027-02-28'],
      ['2027-02-28T18:00:00Z', 2, '2027-02-28'],
      ['2027-03-31T11:00:00Z', 3, '2027-03-31'],
      ['2027-04-30T11:00:00Z', 4, '2027-04-30'],
    ] as const) {
      clock(at);
      await upkeep.periodRollover();
      await upkeep.periodRollover();
      const all = await grants();
      expect(all, at).toHaveLength(count);
      expect(all.at(-1)!.periodStart!.toISOString().slice(0, 10)).toBe(day);
      expect(await balance(a), at).toBe(2000);
    }
    // Yearly to monthly waits for the year to end; monthly to yearly happens at once.
    const p = await billing.previewChange(await again(a), starter);
    expect(p).toMatchObject({ when: 'PERIOD_END', effectiveAt: '2028-01-31T10:00:00.000Z' });
    const b = await owner();
    await subscribe(b);
    pass(10 * DAY);
    const { p: q } = await change(await again(b), { ...starter, interval: 'ANNUAL' });
    expect(q).toMatchObject({ when: 'NOW', creditsNow: 2000 });
    expect((await state(b)).subscription?.interval).toBe('ANNUAL');
    expect(await balance(b)).toBe(2000);
  });

  it('charges a declined upgrade nothing and applies it once the card works', async () => {
    let a = await owner();
    await subscribe(a);
    a = await again(a);
    await delivery.stripe.setCard((await row(a)).externalCustomerId!, 'fail');
    const { result } = await change(a, { ...starter, planKey: 'growth' });
    expect(result.result).toBe('PAYMENT_NEEDED');
    expect(result.paymentUrl).toContain('/invoice/');
    expect((await state(a)).planKey).toBe('starter');
    expect(await balance(a)).toBe(2000);
    await stripe(async (s) => s.setCard((await row(a)).externalCustomerId!, 'ok'));
    expect((await state(a)).planKey).toBe('growth');
    expect(await balance(a)).toBeGreaterThan(7900);
  });

  it('refuses a downgrade below current use, an old price, and mixed changes', async () => {
    let a = await owner();
    await subscribe(a, { ...starter, extraMailboxes: 2 });
    a = await again(a);
    const base = (await mod.get(EntitlementService).fresh(a.workspaceId)).mailboxes!;
    for (let i = 0; i < base; i++) {
      await prisma.inboxConnection.create({
        data: {
          workspaceId: a.workspaceId,
          ownerUserId: a.userId,
          provider: 'SMTP_IMAP' as const,
          emailAddress: `m${i}@${a.workspaceId}.test`,
          emailNormalized: `m${i}@${a.workspaceId}.test`,
        },
      });
    }
    const p = await billing.previewChange(a, starter);
    expect(p.overLimits).toEqual([{ key: 'mailboxes', used: base, limit: base - 2 }]);
    await expect(
      billing.changePlan(a, { ...starter, pricedAt: p.pricedAt }, meta),
    ).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
    });
    const more: PlanChoice = { ...starter, extraMailboxes: 3 };
    await expect(
      billing.changePlan(a, { ...more, pricedAt: Math.floor(Date.now() / 1000) - 3600 }, meta),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      billing.previewChange(a, { ...starter, extraSeats: 1, extraMailboxes: 0 }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      billing.startCheckout(a, { kind: 'SUBSCRIPTION', ...starter }, meta),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('sells packs to paid plans only, and waits for delayed money', async () => {
    let a = await owner();
    await expect(
      billing.startCheckout(a, { kind: 'PACK', packKey: 'pack_1k' }, meta),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await subscribe(a);
    a = await again(a);
    const { url } = await billing.startCheckout(a, { kind: 'PACK', packKey: 'pack_1k' }, meta);
    const session = sessionOf(url);
    await stripe((s) => s.completeCheckout(session, 'later'));
    const cs = await prisma.billingCheckout.findFirstOrThrow({
      where: { externalSessionId: session },
    });
    expect((await queries.checkout(a, cs.id)).status).toBe('PROCESSING');
    expect(await balance(a)).toBe(2000);
    await stripe((s) => s.payLater(session, true));
    expect(await queries.checkout(a, cs.id)).toMatchObject({ status: 'COMPLETED', credits: 1000 });
    expect(await balance(a)).toBe(3000);
    await expect(queries.checkout(await owner(), cs.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    // Part of it refunded: only recorded.
    const paid = await prisma.billingCheckout.findUniqueOrThrow({ where: { id: cs.id } });
    await stripe((s) => s.refund(paid.externalPaymentRef!, 100));
    expect(await balance(a)).toBe(3000);
    await stripe((s) => s.dispute(paid.externalPaymentRef!));
    expect(
      await prisma.paymentEvent.count({
        where: { workspaceId: a.workspaceId, type: 'payment.disputed' },
      }),
    ).toBe(1);
  });

  it('confirms a payment from the return page when the webhook is lost', async () => {
    const a = await owner();
    const { url } = await billing.startCheckout(a, { kind: 'SUBSCRIPTION', ...starter }, meta);
    await delivery.stripe.completeCheckout(sessionOf(url));
    await delivery.stripe.takeEvents();
    const cs = await prisma.billingCheckout.findFirstOrThrow({
      where: { workspaceId: a.workspaceId },
    });
    expect(await queries.checkout(a, cs.id)).toMatchObject({ status: 'COMPLETED', credits: 2000 });
    expect((await state(a)).workspaceStatus).toBe('ACTIVE');
  });

  it('ends trials with notices on days 0, 14 and 25, once each', async () => {
    const a = await owner();
    pass(14 * DAY + HOUR);
    await upkeep.trialExpiry();
    await upkeep.trialExpiry();
    expect(await state(a)).toMatchObject({
      workspaceStatus: 'READ_ONLY',
      readOnly: { reason: 'TRIAL_ENDED' },
    });
    const ended = async () => (await notices(a)).filter((t) => t === 'billing.trial_ended').length;
    expect(await ended()).toBe(1);
    pass(13 * DAY);
    await upkeep.trialExpiry();
    expect(await ended()).toBe(1);
    pass(DAY);
    await upkeep.trialExpiry();
    expect(await ended()).toBe(2);
    pass(11 * DAY);
    await upkeep.trialExpiry();
    pass(DAY);
    await upkeep.trialExpiry();
    expect(await ended()).toBe(3);
    await subscribe(await again(a));
    expect((await state(a)).workspaceStatus).toBe('ACTIVE');
  });

  it('repairs a plan that Stripe changed without telling us', async () => {
    const a = await owner();
    await subscribe(a);
    await delivery.stripe.cancel((await row(a)).externalSubscriptionId!, true);
    await delivery.stripe.takeEvents();
    pass(HOUR);
    const { repaired } = await upkeep.reconcile();
    expect(repaired).toBeGreaterThanOrEqual(1);
    expect((await state(a)).workspaceStatus).toBe('READ_ONLY');
  });

  it('stops the renewal with a deletion, undoes it with a restore, and archives before a purge', async () => {
    const a = await owner();
    await subscribe(a);
    const lifecycle = mod.get(BillingLifecycle);
    await lifecycle.onDeletionRequested(a.workspaceId);
    expect((await state(a)).subscription?.cancelAt).not.toBeNull();
    pass(2_000);
    await lifecycle.onRestored(a.workspaceId);
    expect((await state(a)).subscription?.cancelAt).toBeNull();
    // Cancelled by the customer before: a restore leaves that alone.
    pass(2_000);
    await stripe(async (s) => s.cancel((await row(a)).externalSubscriptionId!));
    await lifecycle.onDeletionRequested(a.workspaceId);
    await lifecycle.onRestored(a.workspaceId);
    expect((await state(a)).subscription?.cancelAt).not.toBeNull();

    await lifecycle.beforePurge(a.workspaceId);
    await lifecycle.beforePurge(a.workspaceId);
    const kept = await prisma.billingArchive.findMany({
      where: { formerWorkspaceId: a.workspaceId },
    });
    expect(kept.map((k) => k.kind).sort()).toEqual([
      'CHECKOUT',
      'CREDIT_GRANT',
      'PAYMENT',
      'SUBSCRIPTION',
    ]);
    expect(JSON.stringify(kept)).not.toContain('@');
    const { externalSubscriptionId } = await row(a);
    const live = await delivery.stripe.send({
      method: 'GET',
      url: `https://api.stripe.com/v1/subscriptions/${externalSubscriptionId}`,
      headers: { authorization: 'Bearer test' },
      timeoutMs: 1000,
    });
    expect((live.body as { status: string }).status).toBe('canceled');
  });
});
