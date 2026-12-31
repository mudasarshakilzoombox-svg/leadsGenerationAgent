/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest bodies are untyped JSON; each assertion checks their shape. */
// Support access (PRD SA-05, ADR-0071): one workspace, 30 minutes, read-only by default. The write
// block is generated from the route table, so a new route is refused until it is marked. Looking
// leaves no trace, both logs hold every step, and access ends with the sign-in, the role or the
// address. Also the customer's audit log page (CMP-06).
import { randomBytes, randomUUID } from 'node:crypto';
import { AuditLogPageSchema, MeResponseSchema, SupportSessionPageSchema } from '@lga/contracts';
import { SupportAccess } from '@lga/core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { apiRoutes } from '../../../src/openapi/route-table.js';
import { Harness, type TestUser } from '../auth/harness.js';

const IP = '198.18.253.1';
const REASON = 'You asked us to check your ICP';
let h: Harness;
let root: TestUser;
let owner: TestUser;
let member: TestUser;
let other: TestUser;
let ws: string;
let otherWs: string;
let contactId: string;
let conversationId: string;
let profileId: string;
let icpId: string;
let draftId: string;
let activeId: string;

const path = (p = '', w = ws) => `/workspaces/${w}${p}`;
const start = (workspaceId = ws) =>
  root.client.post('/admin/impersonations', { workspaceId, reason: REASON });
const write = () =>
  root.client.post('/admin/impersonations/current/write', { workspaceName: 'Support Co' });
const running = () =>
  h.prisma.supportSession.findFirstOrThrow({ where: { adminUserId: root.id, endedAt: null } });

beforeAll(async () => {
  h = await Harness.create({ ADMIN_IP_ALLOWLIST: IP });
  root = await h.superAdmin('sup-root', IP);
  owner = await h.verifiedUser('sup-owner');
  ws = await h.createWorkspace(owner.client, 'Support Co');
  await h.allowSeats(ws, 5);
  member = await h.addMember(owner.client, ws, 'MEMBER', 'sup-member');
  other = await h.verifiedUser('sup-other');
  otherWs = await h.createWorkspace(other.client, 'Other Co');

  const p = h.prisma;
  profileId = (
    await p.businessProfile.create({
      data: {
        workspaceId: ws,
        name: 'Support Profile',
        websiteUrl: 'https://support.example',
        domain: `support-${ws.slice(-6)}.example`,
        status: 'READY',
      },
    })
  ).id;
  icpId = (
    await p.icp.create({
      data: { workspaceId: ws, businessProfileId: profileId, name: 'ICP', status: 'ACTIVE' },
    })
  ).id;
  const campaign = (status: 'DRAFT' | 'ACTIVE') =>
    p.campaign.create({
      data: { workspaceId: ws, businessProfileId: profileId, icpId, name: status, status },
    });
  draftId = (await campaign('DRAFT')).id;
  activeId = (await campaign('ACTIVE')).id;
  const email = `lee-${ws.slice(-6)}@prospect.example`;
  contactId = (
    await p.contact.create({
      data: {
        workspaceId: ws,
        fullName: 'Lee Park',
        email,
        emailNormalized: email,
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'MANUAL',
      },
    })
  ).id;
  const mailbox = await p.inboxConnection.create({
    data: {
      workspaceId: ws,
      ownerUserId: owner.id,
      provider: 'SMTP_IMAP',
      emailAddress: `sam-${ws.slice(-6)}@support.example`,
      emailNormalized: `sam-${ws.slice(-6)}@support.example`,
    },
  });
  conversationId = (
    await p.conversation.create({
      data: {
        workspaceId: ws,
        inboxConnectionId: mailbox.id,
        contactId,
        subject: 'Hello',
        isUnread: true,
      },
    })
  ).id;
  const message = await p.message.create({
    data: {
      workspaceId: ws,
      conversationId,
      inboxConnectionId: mailbox.id,
      contactId,
      direction: 'INBOUND',
      status: 'RECEIVED',
      inboundKind: 'REPLY',
      rfcMessageId: `<${randomUUID()}@prospect.example>`,
      fromEmail: email,
      toEmails: ['sam@support.example'],
      subject: 'Re: Hello',
      bodyText: 'Can we talk?',
      receivedAt: new Date(),
    },
  });
  await p.replyClassification.create({
    data: {
      workspaceId: ws,
      messageId: message.id,
      category: 'INTERESTED',
      confidence: '0.95',
      summary: 'Wants a call.',
      actions: [],
    },
  });
}, 60_000);
afterAll(async () => h?.close());

beforeEach(async () => {
  await h.passMfa(root);
});
afterEach(async () => {
  await h.app.get(SupportAccess).endExpired(new Date(Date.now() + 86_400_000));
  root.client.supportCookie = undefined;
});

describe('starting and ending', () => {
  it('shows one workspace as Support, tells the Owner once, and is in both logs', async () => {
    const res = await start();
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.headers['set-cookie']![0]).toMatch(/HttpOnly.*Secure.*SameSite=Strict/);
    const me = MeResponseSchema.parse((await root.client.get('/auth/me')).body);
    expect(me.support).toMatchObject({ workspaceId: ws, writeUntil: null });
    expect(me.memberships).toHaveLength(1);
    expect(me.memberships[0]).toMatchObject({
      workspace: { id: ws },
      roleKey: 'READ_ONLY',
      permissions: ['analytics.view', 'audit.view'],
    });
    const left = new Date(me.support!.expiresAt).getTime() - Date.now();
    expect(left).toBeGreaterThan(29 * 60_000);
    expect(left).toBeLessThanOrEqual(30 * 60_000);

    // The Owner reads the reason; nobody learns who it was.
    const mail = await h.lastEmail(owner.email, 'support.access_started');
    expect(mail!.text).toContain(REASON);
    expect(mail!.text).not.toContain('sup-root');
    const bell = await owner.client.get(path('/notifications'));
    expect(bell.body.data[0]).toMatchObject({
      type: 'support.access_started',
      title: 'Support opened your workspace',
      body: `Reason: ${REASON}`,
    });
    expect((await member.client.get(path('/notifications'))).body.data).toEqual([]);

    // Members and seats are unchanged.
    expect(await h.prisma.workspaceMember.count({ where: { workspaceId: ws } })).toBe(2);

    expect((await root.client.delete('/admin/impersonations/current')).status).toBe(204);
    expect(root.client.supportCookie).toBeUndefined();
    expect((await root.client.get(path())).status).toBe(404);
    const rows = await h.prisma.auditLog.findMany({
      where: { action: { in: ['support.started', 'support.ended'] }, actorUserId: root.id },
    });
    const kinds = rows.map((r) => `${r.action} ${r.workspaceId ? 'customer' : 'platform'}`);
    expect(kinds.sort()).toEqual([
      'support.ended customer',
      'support.ended platform',
      'support.started customer',
      'support.started platform',
    ]);
    // The staff member's address stays out of the customer's rows.
    expect(rows.filter((r) => r.workspaceId).every((r) => r.ip === null)).toBe(true);
  });

  it('needs a reason, an existing workspace, and no membership', async () => {
    const body = { workspaceId: ws, reason: 'short' };
    expect((await root.client.post('/admin/impersonations', body)).status).toBe(400);
    expect((await start(randomUUID())).status).toBe(404);
    const own = await h.createWorkspace(root.client, 'Own Co');
    expect((await start(own)).status).toBe(409);
  });

  it('a second one replaces the first; two at once leave one running', async () => {
    await start();
    const first = root.client.supportCookie;
    await start(otherWs);
    expect(root.client.supportCookie).not.toBe(first);
    expect((await root.client.get(path())).status).toBe(404);
    expect((await root.client.get(path('', otherWs))).status).toBe(200);
    await Promise.all([start(), start(otherWs)]);
    expect(
      await h.prisma.supportSession.count({ where: { adminUserId: root.id, endedAt: null } }),
    ).toBe(1);
  });

  it('is listed for Super Admins, who can end any of them', async () => {
    await start();
    const list = SupportSessionPageSchema.parse(
      (await root.client.get(`/admin/impersonations?workspaceId=${ws}&limit=1`)).body,
    );
    expect(list.data[0]).toMatchObject({ workspaceName: 'Support Co', reason: REASON });
    expect(list.data[0]!.endedAt).toBeNull();
    const second = await h.superAdmin('sup-second', IP);
    const id = list.data[0]!.id;
    expect((await second.client.delete(`/admin/impersonations/${id}`)).status).toBe(204);
    expect((await root.client.get(path())).status).toBe(404);
  });
});

it('keeps exports and data requests closed, also in write mode', async () => {
  const closed = apiRoutes().filter(
    (r) => r.path.startsWith('workspaces/') && /export|dsar-requests/.test(r.path),
  );
  expect(closed.length).toBeGreaterThanOrEqual(8);
  await start();
  for (const mode of ['read-only', 'write']) {
    if (mode === 'write') expect((await write()).status).toBe(200);
    for (const route of closed) {
      const url = `/${route.path.replace(':workspaceId', ws).replace(/:\w+/g, randomUUID())}`;
      const res = await root.client.request(
        route.method.toLowerCase() as 'get',
        url,
        route.method === 'GET' ? undefined : {},
      );
      expect([res.status, res.body.code], `${mode} ${route.key}`).toEqual([
        403,
        'PERMISSION_DENIED',
      ]);
    }
  }
});

describe('what ends it', () => {
  it.each([
    [
      'the 30 minutes',
      async () => {
        await h.prisma.supportSession.updateMany({
          where: { adminUserId: root.id, endedAt: null },
          data: { expiresAt: new Date(Date.now() - 1) },
        });
      },
    ],
    ['the two-step check getting old', () => h.passMfa(root, new Date(Date.now() - 43_260_000))],
    [
      'losing the role',
      async () => {
        await h.prisma.user.update({ where: { id: root.id }, data: { platformRole: 'NONE' } });
        await h.flushSessionCache();
      },
    ],
    [
      'another address',
      () => {
        Object.assign(root.client, { ip: '198.18.9.9' });
        return Promise.resolve();
      },
    ],
  ])('%s', async (_name, change) => {
    await start();
    expect((await root.client.get(path())).status).toBe(200);
    try {
      await change();
      expect((await root.client.get(path())).status).toBe(404);
      expect((await root.client.get('/auth/me')).body.support ?? null).toBeNull();
    } finally {
      Object.assign(root.client, { ip: IP });
      await h.prisma.user.update({
        where: { id: root.id },
        data: { platformRole: 'SUPER_ADMIN' },
      });
      await h.flushSessionCache();
    }
  });

  it('signing out, and the cookie is useless in another sign-in', async () => {
    await start();
    const stolen = root.client.supportCookie;
    owner.client.supportCookie = stolen;
    expect((await owner.client.get('/auth/me')).body.support ?? null).toBeNull();
    owner.client.supportCookie = undefined;

    const { id } = await running();
    expect((await root.client.post('/auth/logout')).status).toBe(204);
    expect(root.client.supportCookie).toBeUndefined();
    const row = await h.prisma.supportSession.findUniqueOrThrow({ where: { id } });
    expect(row.endReason).toBe('SIGNED_OUT');
    const login = await root.client.post('/auth/login', {
      email: root.email,
      password: root.password,
    });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    await h.passMfa(root);
    root.client.supportCookie = stolen;
    expect((await root.client.get(path())).status).toBe(404);
  });

  it('time running out is audited by the reconciler, once', async () => {
    await start();
    const { id } = await running();
    const later = new Date(Date.now() + 31 * 60_000);
    const service = h.app.get(SupportAccess);
    await Promise.all([service.endExpired(later), service.endExpired(later)]);
    const rows = await h.prisma.auditLog.findMany({
      where: { targetId: id, action: 'support.ended' },
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]!.metadata).toMatchObject({ how: 'EXPIRED' });
  });
});

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
const table = apiRoutes().filter(
  (r) => !r.path.startsWith('admin/') && !r.isPublic && !r.supportAllowed,
);
const call = (route: (typeof table)[number], body: unknown = {}) =>
  root.client.request(
    route.method.toLowerCase() as Method,
    `/${route.path
      .replace(':workspaceId', ws)
      .replace(':contactId', contactId)
      .replace(':conversationId', conversationId)
      .replace(':profileId', profileId)
      .replace(':icpId', icpId)
      .replace(':campaignId', draftId)
      .replace(/:\w+/g, randomUUID())}`,
    route.method === 'GET' ? undefined : body,
    { 'Idempotency-Key': `sup-${randomBytes(8).toString('hex')}`, 'If-Match': '"1"' },
  );

describe('read-only by default, generated from the route table', () => {
  it('refuses every change; write mode opens only the marked ones', async () => {
    const changes = table.filter((r) => r.method !== 'GET');
    expect(changes.length).toBeGreaterThan(80);
    await start();
    for (const route of changes) {
      const res = await call(route);
      expect([res.status, res.body.code], route.key).toEqual([403, 'PERMISSION_DENIED']);
    }
    expect((await write()).status).toBe(200);
    for (const route of changes) {
      // An empty body: what gets past the guards is refused as invalid and changes nothing.
      const res = await call(route);
      if (route.supportWritable) {
        expect([401, 403], route.key).not.toContain(res.status);
        expect(res.status, route.key).toBeGreaterThanOrEqual(400);
      } else expect([res.status, res.body.code], route.key).toEqual([403, 'PERMISSION_DENIED']);
    }
  }, 60_000);

  it('any other workspace is a 404, for every read', async () => {
    await start();
    const reads = table.filter((r) => r.method === 'GET' && r.tenantGuarded);
    for (const route of reads) {
      const url = `/${route.path.replace(':workspaceId', otherWs).replace(/:\w+/g, randomUUID())}`;
      expect((await root.client.get(url)).status, route.key).toBe(404);
    }
  }, 60_000);

  it('looking leaves no trace', async () => {
    await start();
    const tables = await h.prisma.$queryRaw<Array<{ t: string }>>`
      SELECT c.table_name AS t FROM information_schema.columns c
      JOIN information_schema.tables b USING (table_schema, table_name)
      WHERE c.table_schema = 'public' AND c.column_name = 'workspace_id'
        AND b.table_type = 'BASE TABLE' ORDER BY 1`;
    const snapshot = async () => {
      const out: Record<string, string> = {};
      for (const { t } of tables) {
        const [row] = await h.prisma.$queryRawUnsafe<[{ h: string }]>(
          `SELECT count(*) || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)), '') AS h
             FROM "${t}" x WHERE workspace_id = '${ws}'`,
        );
        out[t] = row.h;
      }
      return out;
    };
    expect(tables.length).toBeGreaterThan(40);
    const before = await snapshot();
    const reads = table.filter((r) => r.method === 'GET');
    let opened = 0;
    for (const route of reads) {
      const res = await call(route);
      expect(res.status, `${route.key} ${JSON.stringify(res.body)}`).toBeLessThan(500);
      if (res.status === 200) opened++;
    }
    expect(opened).toBeGreaterThan(30);
    expect(await snapshot()).toEqual(before);
    // The conversation is still unread, and no reply was suggested.
    const c = await h.prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } });
    expect(c.isUnread).toBe(true);
  }, 60_000);
});

describe('write mode', () => {
  const etag = async (p: string) => ({
    'If-Match': (await root.client.get(path(p))).headers.etag as string,
  });

  it('is confirmed with the workspace name and ends after 10 minutes', async () => {
    await start();
    const wrong = await root.client.post('/admin/impersonations/current/write', {
      workspaceName: 'Another Co',
    });
    expect(wrong.status).toBe(400);
    const on = await write();
    const until = new Date(on.body.support.writeUntil as string).getTime() - Date.now();
    expect(until).toBeGreaterThan(9 * 60_000);
    expect(until).toBeLessThanOrEqual(10 * 60_000);
    await h.prisma.supportSession.updateMany({
      where: { adminUserId: root.id, endedAt: null },
      data: { writeUntil: new Date(Date.now() - 1) },
    });
    const res = await root.client.patch(path(), { legalName: 'Too late' }, { 'If-Match': '"1"' });
    expect([res.status, res.body.code]).toEqual([403, 'PERMISSION_DENIED']);
  });

  it('never lasts longer than the session', async () => {
    await start();
    const soon = new Date(Date.now() + 120_000);
    await h.prisma.supportSession.updateMany({
      where: { adminUserId: root.id, endedAt: null },
      data: { expiresAt: soon },
    });
    expect((await write()).body.support.writeUntil).toBe(soon.toISOString());
  });

  it('corrects settings and records, and the customer sees Support did it', async () => {
    await start();
    await write();
    const saved = await root.client.patch(path(), { legalName: 'Support Co Ltd' }, await etag(''));
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const contact = await root.client.patch(
      path(`/contacts/${contactId}`),
      { title: 'Head of Sales' },
      await etag(`/contacts/${contactId}`),
    );
    expect(contact.status, JSON.stringify(contact.body)).toBe(200);
    const page = AuditLogPageSchema.parse(
      (await owner.client.get(path('/audit-log?actor=support'))).body,
    );
    const mine = page.data.filter((r) =>
      ['workspace.settings_updated', 'contact.updated'].includes(r.action),
    );
    expect(mine).toHaveLength(2);
    expect(mine.every((r) => r.actor.kind === 'SUPPORT' && r.actor.name === null)).toBe(true);
    const row = await h.prisma.auditLog.findFirstOrThrow({
      where: { workspaceId: ws, action: 'contact.updated' },
    });
    expect(row).toMatchObject({ actorType: 'SUPPORT', actorUserId: root.id });
    expect(row.metadata).toHaveProperty('supportSessionId');
  });

  it('cannot start anything that costs credits or loosens approval', async () => {
    await start();
    await write();
    for (const body of [
      { launchRequiresApproval: false },
      { autoVerify: true },
      { autoResearch: false },
    ]) {
      const res = await root.client.patch(path(), body, await etag(''));
      expect(res.status, JSON.stringify(body)).toBe(403);
    }
    // Automatic verification is on: a new address would be checked, for a credit.
    const res = await root.client.patch(
      path(`/contacts/${contactId}`),
      { email: `new-${ws.slice(-6)}@prospect.example` },
      await etag(`/contacts/${contactId}`),
    );
    expect(res.status).toBe(403);
    expect(await h.prisma.usageLedger.count({ where: { workspaceId: ws } })).toBe(0);
  });

  it('edits draft campaigns only', async () => {
    await start();
    await write();
    const edit = async (id: string) =>
      root.client.patch(
        path(`/campaigns/${id}`),
        { name: 'Renamed by Support' },
        await etag(`/campaigns/${id}/setup`),
      );
    const draft = await edit(draftId);
    expect(draft.status, JSON.stringify(draft.body)).toBe(200);
    expect((await edit(activeId)).status).toBe(403);
  });
});

describe('the audit log page (CMP-06)', () => {
  it('is for Owners and Admins of that workspace', async () => {
    expect((await member.client.get(path('/audit-log'))).status).toBe(403);
    expect((await other.client.get(path('/audit-log'))).status).toBe(404);
    const admin = await h.addMember(owner.client, ws, 'ADMIN', 'sup-admin');
    expect((await admin.client.get(path('/audit-log'))).status).toBe(200);
  });

  it('says who did what, with sign-ins of members since they joined', async () => {
    await member.client.post('/auth/login', { email: member.email, password: 'not the password' });
    const page = AuditLogPageSchema.parse(
      (await owner.client.get(path('/audit-log?limit=100'))).body,
    );
    const texts = page.data.map((r) => `${r.actor.name ?? r.actor.kind} ${r.text}`);
    expect(texts.some((t) => t.includes('sup-owner created the workspace'))).toBe(true);
    expect(texts.some((t) => t.includes('sup-member joined the workspace'))).toBe(true);
    expect(texts.some((t) => t.includes('sup-member entered a wrong password'))).toBe(true);
    // Nobody from another workspace, and no address, email or browser.
    expect(JSON.stringify(page)).not.toContain('sup-other');
    expect(JSON.stringify(page)).not.toMatch(/198\.18\.|Mozilla|prospect\.example/);
  });

  it('filters by person, kind and day, and pages without gaps', async () => {
    const get = async (q: string) =>
      AuditLogPageSchema.parse((await owner.client.get(path(`/audit-log?${q}`))).body);
    const byMember = await get(`actor=${member.id}&limit=100`);
    expect(byMember.data.length).toBeGreaterThan(0);
    expect(byMember.data.every((r) => r.actor.name?.includes('sup-member'))).toBe(true);
    // A staff id finds nothing: Support is not a person the customer can look up.
    expect((await get(`actor=${root.id}`)).data).toEqual([]);
    const members = await get('group=members&limit=100');
    expect(new Set(members.data.map((r) => r.action.split('.')[0]))).toEqual(
      new Set(
        ['member', 'invitation'].filter((k) => members.data.some((r) => r.action.startsWith(k))),
      ),
    );
    const today = new Date().toISOString().slice(0, 10);
    expect((await get(`from=${today}&to=${today}`)).data.length).toBeGreaterThan(0);
    expect((await get('to=2020-01-01')).data).toEqual([]);

    const all = (await get('limit=100')).data.map((r) => r.id);
    const paged: string[] = [];
    let cursor: string | null = null;
    do {
      const p: { data: { id: string }[]; nextCursor: string | null } = await get(
        `limit=7${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      paged.push(...p.data.map((r) => r.id));
      cursor = p.nextCursor;
    } while (cursor && paged.length < 100);
    expect(paged.slice(0, all.length)).toEqual(all);
  });
});
