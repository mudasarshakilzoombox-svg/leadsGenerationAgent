/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest bodies are untyped JSON; each assertion checks their shape. */
// Payments over HTTP (BIL-01 to BIL-06, P5.2, ADR-0069): who may do what, cross-tenant 404s, the
// signed webhook route with its raw body, the fake payment pages, and read-only workspaces.
// The rules themselves are covered by apps/worker/test/integration/billing.int.test.ts.
import { randomUUID } from 'node:crypto';
import {
  BillingWebhooks,
  FAKE_STRIPE_WEBHOOK_SECRET,
  FakeStripeDelivery,
  signStripePayload,
} from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { httpClient } from '../../test-app.js';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let others: TestUser[];
let outsider: TestUser;
let workspaceId: string;
let outsiderWorkspaceId: string;

const plan = { planKey: 'starter', interval: 'MONTHLY', extraSeats: 0, extraMailboxes: 0 };
const key = () => ({ 'idempotency-key': randomUUID().replaceAll('-', '') });
const ws = (path: string, id = workspaceId) => `/workspaces/${id}/billing/${path}`;

/** What the worker's `webhooks` queue does. */
async function work(): Promise<void> {
  const rows = await h.prisma.webhookEvent.findMany({
    where: { provider: 'stripe', status: { in: ['RECEIVED', 'FAILED'] } },
    orderBy: { id: 'asc' },
    select: { id: true },
  });
  for (const { id } of rows) await h.app.get(BillingWebhooks).process(id);
}

beforeAll(async () => {
  h = await Harness.create({ INTEGRATIONS_MODE: 'fake' });
  owner = await h.verifiedUser('pay-owner');
  workspaceId = await h.createWorkspace(owner.client, 'Payments Co');
  await h.allowSeats(workspaceId, 10);
  others = [
    await h.addMember(owner.client, workspaceId, 'ADMIN', 'pay-admin'),
    await h.addMember(owner.client, workspaceId, 'MEMBER', 'pay-member'),
    await h.addMember(owner.client, workspaceId, 'READ_ONLY', 'pay-reader'),
  ];
  outsider = await h.verifiedUser('pay-outsider');
  outsiderWorkspaceId = await h.createWorkspace(outsider.client, 'Outsider Payments Co');
});

afterAll(async () => {
  await h?.close();
});

describe('payments over HTTP', () => {
  it('lets every role read the plan and only the Owner act on it', async () => {
    for (const user of [owner, ...others]) {
      const res = await user.client.get(ws('subscription'));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        workspaceStatus: 'TRIALING',
        planKey: 'trial',
        paymentsAvailable: true,
        subscription: null,
      });
    }
    for (const { client } of others) {
      const answers = [
        await client.post(ws('checkout'), { kind: 'SUBSCRIPTION', ...plan }, key()),
        await client.get(ws(`checkouts/${randomUUID()}`)),
        await client.post(ws('change/preview'), plan),
        await client.post(ws('change'), plan, key()),
        await client.delete(ws('change'), undefined, key()),
        await client.post(ws('portal'), undefined, key()),
      ];
      expect(answers.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403]);
    }
  });

  it('answers 404 to another workspace on every route', async () => {
    const { client } = outsider;
    const answers = [
      await client.get(ws('subscription')),
      await client.post(ws('checkout'), { kind: 'SUBSCRIPTION', ...plan }, key()),
      await client.get(ws(`checkouts/${randomUUID()}`)),
      await client.post(ws('change/preview'), plan),
      await client.post(ws('change'), plan, key()),
      await client.delete(ws('change'), undefined, key()),
      await client.post(ws('portal'), undefined, key()),
    ];
    expect(answers.map((r) => r.status)).toEqual([404, 404, 404, 404, 404, 404, 404]);
  });

  it('refuses prices, unknown plans and too many add-ons from the client', async () => {
    for (const body of [
      { kind: 'SUBSCRIPTION', ...plan, price: 1 },
      { kind: 'SUBSCRIPTION', ...plan, planKey: 'trial' },
      { kind: 'SUBSCRIPTION', ...plan, extraSeats: 101 },
      { kind: 'PACK', packKey: 'pack_free' },
    ]) {
      const res = await owner.client.post(ws('checkout'), body, key());
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect((await owner.client.post(ws('checkout'), {})).status).toBe(400);
  });

  it('takes the Owner through the payment page and back, once per click', async () => {
    const click = key();
    const body = { kind: 'SUBSCRIPTION', ...plan };
    const first = await owner.client.post(ws('checkout'), body, click);
    const again = await owner.client.post(ws('checkout'), body, click);
    expect(first.status).toBe(200);
    expect(again.body).toEqual(first.body);

    const path = new URL(first.body.url as string).pathname;
    const anyone = httpClient(h.app);
    const page = await anyone.get(path);
    expect(page.status).toBe(200);
    expect(page.text).toContain('Pay now');
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    const paid = await anyone.get(`${path}/pay`);
    expect(paid.status).toBe(302);
    const back = new URL(paid.headers.location!);
    const checkoutId = back.searchParams.get('checkout')!;
    expect(back.pathname).toMatch(/\/billing\/return$/);
    // A reload pays nothing twice.
    expect((await anyone.get(`${path}/pay`)).headers.location).toBe(paid.headers.location);

    await work();
    const state = await owner.client.get(ws(`checkouts/${checkoutId}`));
    expect(state.body).toMatchObject({ status: 'COMPLETED', planKey: 'starter', credits: 2000 });
    // Not visible through another workspace, even to its Owner.
    const foreign = await outsider.client.get(ws(`checkouts/${checkoutId}`, outsiderWorkspaceId));
    expect(foreign.status).toBe(404);
    const after = await others[2]!.client.get(ws('subscription'));
    expect(after.body).toMatchObject({ workspaceStatus: 'ACTIVE', planKey: 'starter' });
  });

  it('changes the plan at the price shown, and the portal opens', async () => {
    const to = { ...plan, planKey: 'growth' };
    const preview = await owner.client.post(ws('change/preview'), to);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ when: 'NOW', overLimits: [] });
    const change = await owner.client.post(
      ws('change'),
      { ...to, pricedAt: preview.body.pricedAt as string },
      key(),
    );
    expect(change.status).toBe(200);
    expect(change.body).toMatchObject({ result: 'CHANGED', state: { planKey: 'growth' } });
    expect((await owner.client.delete(ws('change'), undefined, key())).status).toBe(409);
    const portal = await owner.client.post(ws('portal'), undefined, key());
    expect(portal.status).toBe(200);
    const page = await httpClient(h.app).get(new URL(portal.body.url as string).pathname);
    expect(page.text).toContain('Fake billing portal');
  });

  it('accepts only signed webhooks, over the exact bytes', async () => {
    const send = (body: string, signature?: string, type = 'application/json') => {
      const req = httpClient(h.app).post('/webhooks/stripe').set('content-type', type);
      return (signature ? req.set('stripe-signature', signature) : req).send(body);
    };
    // Spaces a JSON parser would drop: the signature must still match.
    const event = `{ "id": "evt_${randomUUID()}",  "type": "product.updated", "created": 1, "data": { "object": { "id": "prod_1" } } }`;
    const signature = signStripePayload(event, FAKE_STRIPE_WEBHOOK_SECRET);
    expect((await send(event)).status).toBe(400);
    expect((await send(event, 't=1,v1=00')).status).toBe(400);
    expect((await send(`${event} `, signature)).status).toBe(400);
    expect((await send(event, signature)).status).toBe(200);
    expect((await send(event, signature, 'application/json; charset=utf-8')).status).toBe(200);
    const id = (JSON.parse(event) as { id: string }).id;
    const rows = await h.prisma.webhookEvent.findMany({ where: { externalId: id } });
    expect(rows).toHaveLength(1);
    expect((await send('x'.repeat(300_000), signature)).status).toBe(413);
    expect((await httpClient(h.app).post('/api/v1/webhooks/stripe')).status).not.toBe(200);
  });

  it('keeps payment, reading and exports open in a read-only workspace, and nothing else', async () => {
    const sub = await h.prisma.subscription.findUniqueOrThrow({ where: { workspaceId } });
    await h.app.get(FakeStripeDelivery).run((s) => s.cancel(sub.externalSubscriptionId!, true));
    await work();
    expect((await owner.client.get(ws('subscription'))).body).toMatchObject({
      workspaceStatus: 'READ_ONLY',
      readOnly: { reason: 'CANCELED' },
    });
    const me = await owner.client.get('/auth/me');
    const { memberships } = me.body as { memberships: { workspace: { id: string } }[] };
    const mine = memberships.find((m) => m.workspace.id === workspaceId);
    expect(mine?.workspace).toMatchObject({ status: 'READ_ONLY', readOnlyReason: 'CANCELED' });
    const list = await owner.client.post(`/workspaces/${workspaceId}/lead-lists`, {
      name: 'Not now',
    });
    expect(list.status).toBe(403);
    expect(list.body.code).toBe('WORKSPACE_RESTRICTED');
    const file = await owner.client.post(`/workspaces/${workspaceId}/exports/meetings`, {});
    expect(file.status).toBe(200);
    const checkout = await owner.client.post(
      ws('checkout'),
      { kind: 'SUBSCRIPTION', ...plan },
      key(),
    );
    expect(checkout.status).toBe(200);
  });
});
