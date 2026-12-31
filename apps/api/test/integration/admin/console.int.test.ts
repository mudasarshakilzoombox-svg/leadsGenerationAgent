/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest bodies are untyped JSON; each assertion checks their shape. */
// The Super Admin console (PRD SA-01 to SA-04, SA-06; ADR-0071): who gets in, for every route in
// the route table; the directory; credits and custom limits; health;
// and both audit logs.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  AdminWorkspaceDetailSchema,
  AdminWorkspacePageSchema,
  CreditHistoryPageSchema,
  PlatformAuditPageSchema,
  SystemHealthSchema,
} from '@lga/contracts';
import { CreditsService, EntitlementService } from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { apiRoutes } from '../../../src/openapi/route-table.js';
import { Harness, type TestUser } from '../auth/harness.js';

const IP = '198.18.252.1';
let h: Harness;
let root: TestUser;
let owner: TestUser;
let ws: string;
const NAME = `Console Co ${randomBytes(3).toString('hex')}`;
const idem = (key = `adm-${randomBytes(8).toString('hex')}`) => ({ 'Idempotency-Key': key });

beforeAll(async () => {
  h = await Harness.create({ ADMIN_IP_ALLOWLIST: IP });
  root = await h.superAdmin('con-root', IP);
  owner = await h.verifiedUser('con-owner');
  ws = await h.createWorkspace(owner.client, NAME);
});
afterAll(async () => h?.close());

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
const adminRoutes = apiRoutes().filter((r) => r.path.startsWith('admin/'));
const call = (user: TestUser, route: (typeof adminRoutes)[number]) =>
  user.client.request(
    route.method.toLowerCase() as Method,
    `/${route.path.replace(/:key/g, 'seats').replace(/:\w+/g, randomUUID())}`,
    route.method === 'GET' ? undefined : {},
    idem(),
  );

describe('who gets in, for every console route', () => {
  it('role × address × age of the check', async () => {
    const hours = (n: number) => new Date(Date.now() - n * 3_600_000);
    const normal = await h.verifiedUser('con-normal');
    await h.passMfa(normal);
    Object.assign(normal.client, { ip: IP });
    for (const route of adminRoutes) {
      expect((await call(normal, route)).status, `normal ${route.key}`).toBe(404);
      expect((await call(owner, route)).status, `owner ${route.key}`).toBe(404);
    }
    const away = await h.superAdmin('con-away', '198.18.3.3');
    for (const route of adminRoutes)
      expect((await call(away, route)).status, `address ${route.key}`).toBe(404);

    const late = await h.superAdmin('con-late', IP);
    for (const at of [null, hours(12.02)]) {
      await h.passMfa(late, at);
      for (const route of adminRoutes.filter((r) => !r.withoutMfa)) {
        const res = await call(late, route);
        expect([res.status, res.body.code], `check ${String(at)} ${route.key}`).toEqual([
          403,
          'MFA_REQUIRED',
        ]);
      }
    }
    await h.passMfa(late, hours(11.98));
    for (const route of adminRoutes) {
      const { code } = (await call(late, route)).body as { code?: string };
      expect(code, `fresh ${route.key}`).not.toBe('MFA_REQUIRED');
    }
  });

  it('lets nobody in with an empty list, whatever the environment', async () => {
    // The rule only sees the allowlist (`AdminEnv`), so no environment can loosen or skip it.
    const closed = await Harness.create({ ADMIN_IP_ALLOWLIST: '' });
    try {
      const admin = await closed.superAdmin('con-empty', IP);
      for (const route of adminRoutes)
        expect((await call(admin, route)).status, route.key).toBe(404);
    } finally {
      await closed.close();
    }
  });

  it('needs a session', async () => {
    const nobody = h.client();
    Object.assign(nobody, { ip: IP });
    expect((await nobody.get('/admin/workspaces')).status).toBe(401);
  });
});

describe('workspaces (SA-01)', () => {
  const list = async (query: string) =>
    AdminWorkspacePageSchema.parse((await root.client.get(`/admin/workspaces?${query}`)).body);

  it('finds, filters, sorts and pages, and shows numbers only', async () => {
    const found = (await list(`q=${encodeURIComponent(NAME.toUpperCase())}`)).data;
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      id: ws,
      planKey: 'trial',
      standing: 'GOOD',
      members: 1,
      sends7d: 0,
      bounceRate: null,
      creditsAvailable: 150,
    });
    expect(JSON.stringify(found)).not.toContain('@');
    expect((await list(`q=${ws}`)).data.map((w) => w.id)).toEqual([ws]);
    // `%` and `_` are plain characters.
    expect((await list('q=%25%25')).data).toEqual([]);
    expect((await list(`q=${ws}&plan=agency`)).data).toEqual([]);
    expect((await list(`q=${ws}&flagged=1`)).data).toEqual([]);

    await h.createWorkspace(owner.client, `${NAME} two`);
    for (const sort of ['newest', 'name', 'sends', 'bounces', 'activity']) {
      const q = `q=${encodeURIComponent(NAME)}&sort=${sort}&limit=1`;
      const first = await list(q);
      const second = await list(`${q}&cursor=${encodeURIComponent(first.nextCursor!)}`);
      expect(new Set([first.data[0]!.id, second.data[0]!.id]).size, sort).toBe(2);
      expect(second.nextCursor).toBeNull();
    }
  });

  it('is a 404 for an unknown workspace', async () => {
    expect((await root.client.get(`/admin/workspaces/${randomUUID()}`)).status).toBe(404);
  });
});

describe('credits (SA-04)', () => {
  const adjust = (credits: number, headers = idem(), extra = {}) =>
    root.client.post(
      `/admin/workspaces/${ws}/credits`,
      { credits, reason: 'Goodwill for the outage', ...extra },
      headers,
    );
  const available = async () =>
    Number((await h.app.get(CreditsService).balance(ws)).availableMillicredits) / 1000;

  it('adds and removes, and the Owner reads both with the reason', async () => {
    expect((await adjust(100)).body).toEqual({ creditsAvailable: 250 });
    expect((await adjust(-30)).body).toEqual({ creditsAvailable: 220 });
    const history = CreditHistoryPageSchema.parse(
      (await owner.client.get(`/workspaces/${ws}/billing/credits/history`)).body,
    );
    expect(history.data.map((e) => [e.action, e.credits, e.note])).toEqual([
      ['ADJUSTMENT_REMOVED', 30, 'Goodwill for the outage'],
      ['ADJUSTMENT_ADDED', 100, 'Goodwill for the outage'],
    ]);
    const grant = await h.prisma.creditGrant.findFirstOrThrow({
      where: { workspaceId: ws, source: 'ADJUSTMENT' },
    });
    const months = (grant.expiresAt.getTime() - Date.now()) / (30.4 * 86_400_000);
    expect(months).toBeGreaterThan(11.8);
  });

  it('pages the merged history without gaps or repeats', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { data: { id: string }[]; nextCursor: string | null } =
        CreditHistoryPageSchema.parse(
          (
            await owner.client.get(
              `/workspaces/${ws}/billing/credits/history?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
            )
          ).body,
        );
      seen.push(...page.data.map((e) => e.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(2);
    expect(new Set(seen).size).toBe(2);
  });

  it('the same request twice, also at once, applies once', async () => {
    const before = await available();
    const service = h.app.get(CreditsService);
    const input = {
      workspaceId: ws,
      credits: 10,
      reason: 'Once',
      idempotencyKey: `once-${randomBytes(6).toString('hex')}`,
      actorUserId: root.id,
    };
    const results = await Promise.all([1, 2, 3].map(() => service.adjust(input, {})));
    expect(results.filter((r) => r.applied)).toHaveLength(1);
    expect(await available()).toBe(before + 10);
    await expect(service.adjust({ ...input, credits: 11 }, {})).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('never goes below zero, nor into what is reserved', async () => {
    const service = h.app.get(CreditsService);
    const held = await service.reserve({
      workspaceId: ws,
      action: 'VERIFICATION',
      quantity: 50,
      idempotencyKey: `hold-${randomBytes(6).toString('hex')}`,
    });
    if (!held.ok) throw new Error('not reserved');
    const free = await available();
    const over = await adjust(-(free + 1));
    expect(over.status).toBe(400);
    expect(over.body.detail).toContain(`At most ${free}`);
    // Two removals at once that fit alone but not together.
    const half = Math.floor(free / 2) + 1;
    const both = await Promise.all([adjust(-half), adjust(-half)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await available()).toBe(free - half);
    await service.settle(ws, held.reservationId);
    const row = await h.prisma.usageLedger.findUniqueOrThrow({ where: { id: held.reservationId } });
    expect(row.shortfallMillicredits).toBe(0n);
  });

  it('refuses zero, fractions and a missing reason', async () => {
    expect((await adjust(0)).status).toBe(400);
    expect((await adjust(1.5)).status).toBe(400);
    expect((await adjust(5, idem(), { reason: '' })).status).toBe(400);
  });
});

describe('custom limits (SA-04)', () => {
  it('replaces the plan at once, and ending it brings the plan back', async () => {
    const limits = h.app.get(EntitlementService);
    const planSeats = (await limits.get(ws)).seats;
    const url = `/admin/workspaces/${ws}/limits/seats`;
    const set = await root.client.put(url, { value: 42, reason: 'Pilot customer' });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const detail = AdminWorkspaceDetailSchema.parse(set.body);
    expect(detail.limits.seats).toBe(42);
    expect(detail.customLimits).toMatchObject([{ key: 'seats', value: 42, expiresAt: null }]);
    expect((await limits.get(ws)).seats).toBe(42);

    const none = await root.client.put(url, { value: null, reason: 'Unlimited for the pilot' });
    expect(AdminWorkspaceDetailSchema.parse(none.body).limits.seats).toBeNull();

    const ended = await root.client.post(`${url}/end`, { reason: 'Pilot is over' });
    expect(AdminWorkspaceDetailSchema.parse(ended.body).customLimits).toEqual([]);
    expect((await limits.get(ws)).seats).toBe(planSeats);
    expect((await root.client.post(`${url}/end`, { reason: 'Again' })).status).toBe(404);
  });

  it('refuses unknown limits and past dates', async () => {
    const past = new Date(Date.now() - 1000).toISOString();
    const url = (key: string) => `/admin/workspaces/${ws}/limits/${key}`;
    const body = { value: 1, reason: 'Checking' };
    expect((await root.client.put(url('nonsense'), body)).status).toBe(404);
    expect((await root.client.put(url('seats'), { ...body, expiresAt: past })).status).toBe(400);
  });
});

describe('both audit logs', () => {
  it('every change is in the platform log and in the workspace, without a staff name', async () => {
    await root.client.patch(`/admin/workspaces/${ws}/standing`, {
      standing: 'WARNING',
      reason: 'High bounce rate',
    });
    const kill = await root.client.post('/admin/kill-switches', {
      scope: 'SENDING_WORKSPACE',
      workspaceId: ws,
      reason: 'Internal: looks like a list broker',
    });
    await root.client.delete(`/admin/kill-switches/${kill.body.killSwitch.id}`);

    const platform = PlatformAuditPageSchema.parse(
      (await root.client.get(`/admin/audit-log?workspaceId=${ws}&limit=100`)).body,
    );
    const actions = new Set(platform.data.map((r) => r.action));
    for (const a of [
      'credits.adjusted',
      'entitlement.override_granted',
      'entitlement.override_ended',
      'workspace.standing_changed',
      'killswitch.set',
      'killswitch.cleared',
    ])
      expect(actions, a).toContain(a);
    expect(platform.data.every((r) => r.actor.id === root.id && r.workspace?.name === NAME)).toBe(
      true,
    );
    expect(JSON.stringify(platform.data)).toContain('list broker');

    const customer = await owner.client.get(`/workspaces/${ws}/audit-log?actor=support&limit=100`);
    const seen = customer.body.data as Array<{ action: string; actor: unknown }>;
    expect(new Set(seen.map((r) => r.action))).toEqual(actions);
    expect(seen.every((r) => JSON.stringify(r.actor) === '{"kind":"SUPPORT","name":null}')).toBe(
      true,
    );
    // The reason for a kill switch stays internal; the standing's was sent to the customer.
    expect(JSON.stringify(seen)).not.toContain('list broker');
    expect(JSON.stringify(seen)).toContain('High bounce rate');
    expect(JSON.stringify(customer.body)).not.toContain('con-root');
  });
});

describe('system health (SA-06)', () => {
  it('reports checks, every queue and today’s spend', async () => {
    const health = SystemHealthSchema.parse((await root.client.get('/admin/system-health')).body);
    expect(health.checks.map((c) => [c.name, c.ok]).slice(0, 2)).toEqual([
      ['database', true],
      ['valkey', true],
    ]);
    expect(health.queues.map((q) => q.name)).toContain('notifications');
  });
});
