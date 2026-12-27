/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD MBX-01 (Microsoft 365 through Graph) and MBX-03 (Gmail for test users), P3.1b, ADR-0054:
// start → fake consent page → callback, like a browser, against the fixture-backed Graph and Gmail
// fakes. Covers the signed state cookie (forged, missing, another user's, another session's),
// consent errors, scope checks, duplicates and the plan limit, reconnect with the same account,
// test with token refresh, disconnect with Google revocation, permissions per role and isolation
// between workspaces. Tokens never appear in a response or an audit row.
import { randomBytes } from 'node:crypto';
import {
  createTenantClient,
  fakeOAuthToken,
  MAILBOX_OAUTH_SETTINGS,
  MailboxCredentials,
  type MailboxOAuthSettings,
  valkeyKey,
} from '@lga/core';
import type { Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Client, Harness, STRONG_PASSWORD, type TestUser } from '../auth/harness.js';

const COOKIE = '__Host-lga_mbx_oauth';

let h: Harness;
let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let workspaceId: string;
let slug: string;
let outsiderWorkspaceId: string;
let settings: { gmailTestUsers: string[] };

const tag = randomBytes(3).toString('hex');
const ws = (path = '') => `/workspaces/${workspaceId}${path}`;
const responses: string[] = [];

function setCookie(res: Response, name: string): string | undefined {
  const raw = res.headers['set-cookie'] as unknown;
  const list = Array.isArray(raw) ? (raw as string[]) : typeof raw === 'string' ? [raw] : [];
  const header = list.find((c) => c.startsWith(`${name}=`));
  return header ? header.slice(name.length + 1).split(';')[0] : undefined;
}

function cookieHeader(res: Response, name: string): string | undefined {
  const raw = res.headers['set-cookie'] as unknown;
  const list = Array.isArray(raw) ? (raw as string[]) : typeof raw === 'string' ? [raw] : [];
  return list.find((c) => c.startsWith(`${name}=`));
}

function withCookies(client: Client, extra: Record<string, string | undefined>) {
  const parts = [client.cookie ? `__Host-lga_session=${client.cookie}` : null];
  for (const [k, v] of Object.entries(extra)) if (v) parts.push(`${k}=${v}`);
  return { Cookie: parts.filter(Boolean).join('; ') };
}

const apiPath = (location: string) => {
  const url = new URL(location);
  return `${url.pathname.replace(/^\/api\/v1/, '')}${url.search}`;
};

const resultOf = (location: string) => new URL(location).searchParams.get('mailbox');

interface Flow {
  start: Response;
  /** Where the user ends up (the app), or the provider URL if the flow stopped there. */
  location: string;
  result: string | null;
  stateCookie?: string;
  callbackPath?: string;
}

/** start → fake consent page → authorize → callback, like a browser. */
async function consent(
  client: Client,
  provider: 'microsoft' | 'google',
  address: string,
  opts: {
    grant?: 'all' | 'nosend' | 'deny' | 'admin';
    mailboxId?: string;
    workspace?: string;
    /** Complete the callback as this client (with the starter's cookie). */
    finishAs?: Client;
    cookie?: 'omit' | 'own';
    tamperState?: boolean;
  } = {},
): Promise<Flow> {
  const qs = opts.mailboxId ? `?mailboxId=${opts.mailboxId}` : '';
  const target = opts.workspace ?? workspaceId;
  const start = await client.get(`/workspaces/${target}/mailboxes/oauth/${provider}/start${qs}`);
  responses.push(start.text ?? '');
  if (start.status !== 302) return { start, location: '', result: null };
  const location = start.headers.location as string;
  const consentUrl = new URL(location);
  if (!consentUrl.pathname.startsWith('/api/v1/mailboxes/oauth/fake/')) {
    // Refused before the provider (permission, allowlist, not available).
    return { start, location, result: resultOf(location) };
  }
  const stateCookie = setCookie(start, COOKIE);
  const authorize = await client.get(
    `/mailboxes/oauth/fake/${provider}/authorize?${new URLSearchParams({
      state: consentUrl.searchParams.get('state')!,
      address,
      grant: opts.grant ?? 'all',
    }).toString()}`,
  );
  expect(authorize.status).toBe(302);
  let callbackPath = apiPath(authorize.headers.location as string);
  if (opts.tamperState) callbackPath = callbackPath.replace(/state=[^&]+/, 'state=forged');
  const finisher = opts.finishAs ?? client;
  const callback = await finisher.get(
    callbackPath,
    withCookies(finisher, { [COOKIE]: opts.cookie === 'omit' ? undefined : stateCookie }),
  );
  responses.push(callback.text ?? '');
  expect(callback.status).toBe(302);
  const back = callback.headers.location as string;
  // The cookie is single use: the callback always clears it.
  expect(cookieHeader(callback, COOKIE)).toMatch(/Expires=Thu, 01 Jan 1970/);
  return { start, location: back, result: resultOf(back), stateCookie, callbackPath };
}

async function mailboxRow(address: string) {
  return h.prisma.inboxConnection.findFirst({
    where: { workspaceId, emailNormalized: address, deletedAt: null },
    include: { providerConnection: true },
  });
}

beforeAll(async () => {
  h = await Harness.create({ INTEGRATIONS_MODE: 'fake' });
  settings = h.app.get<MailboxOAuthSettings>(MAILBOX_OAUTH_SETTINGS) as unknown as {
    gmailTestUsers: string[];
  };
  owner = await h.verifiedUser('oauth-owner');
  workspaceId = await h.createWorkspace(owner.client, 'OAuth Mail Co');
  await h.allowSeats(workspaceId, 10);
  admin = await h.addMember(owner.client, workspaceId, 'ADMIN', 'oauth-admin');
  member = await h.addMember(owner.client, workspaceId, 'MEMBER', 'oauth-member');
  reader = await h.addMember(owner.client, workspaceId, 'READ_ONLY', 'oauth-reader');
  outsider = await h.verifiedUser('oauth-outsider');
  outsiderWorkspaceId = await h.createWorkspace(outsider.client, 'Outsider Mail Co');
  slug = (await h.prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId } })).slug;
});

beforeEach(async () => {
  // The connect limit (10 a minute per user) is not what these tests are about.
  const pattern = valkeyKey(h.env, 'rl', 'mailboxes:connect', '*');
  let cursor = '0';
  do {
    const [next, keys] = await h.redis.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    cursor = next;
    if (keys.length) await h.redis.del(...keys);
  } while (cursor !== '0');
  settings.gmailTestUsers = [];
});

afterAll(async () => {
  await h?.close();
});

describe('providers', () => {
  it('lists Microsoft and Google, with the Gmail test-user check for this user (MBX-03 AC1)', async () => {
    const res = await reader.client.get(ws('/mailboxes/oauth/providers'));
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      expect.objectContaining({ provider: 'microsoft', enabled: true, allowed: true }),
      expect.objectContaining({ provider: 'google', enabled: true, allowed: true }),
    ]);
    settings.gmailTestUsers = [owner.email];
    const listed = await owner.client.get(ws('/mailboxes/oauth/providers'));
    expect(listed.body.items[1]).toMatchObject({ provider: 'google', allowed: true });
    const notListed = await member.client.get(ws('/mailboxes/oauth/providers'));
    expect(notListed.body.items[1]).toMatchObject({ provider: 'google', allowed: false });
  });

  it('serves the fake consent page in fake mode only', async () => {
    const page = await owner.client.get('/mailboxes/oauth/fake/microsoft?state=abc');
    expect(page.status).toBe(200);
    expect(page.text).toContain('Fake Microsoft 365 or Outlook.com consent');
  });
});

describe('connect a Microsoft 365 mailbox (MBX-01)', () => {
  const address = `sales@contoso-${tag}.example.com`;
  let mailboxId: string;

  it('redirects to consent with a signed, HttpOnly, Lax state cookie', async () => {
    const start = await owner.client.get(ws('/mailboxes/oauth/microsoft/start'));
    expect(start.status).toBe(302);
    const header = cookieHeader(start, COOKIE)!;
    expect(header).toMatch(/HttpOnly/i);
    expect(header).toMatch(/Secure/i);
    expect(header).toMatch(/SameSite=Lax/i);
    expect(header).toMatch(/Max-Age=600/);
    // The state cookie holds no token and no address.
    expect(header).not.toContain(address);
  });

  it.each([
    ['deny', 'CONSENT_DENIED'],
    ['admin', 'ADMIN_CONSENT_REQUIRED'],
    ['nosend', 'SCOPE_MISSING'],
  ] as const)('refuses %s consent with %s and stores nothing', async (grant, result) => {
    const flow = await consent(owner.client, 'microsoft', address, { grant });
    expect(flow.result).toBe(result);
    expect(new URL(flow.location).pathname).toBe(`/${slug}/integrations`);
    expect(await h.prisma.inboxConnection.count({ where: { workspaceId } })).toBe(0);
    expect(
      await h.prisma.providerConnection.count({ where: { workspaceId, category: 'MAILBOX' } }),
    ).toBe(0);
  });

  it('refuses a forged state, a missing cookie and another user’s cookie', async () => {
    expect((await consent(owner.client, 'microsoft', address, { tamperState: true })).result).toBe(
      'STATE_INVALID',
    );
    const missing = await consent(owner.client, 'microsoft', address, { cookie: 'omit' });
    expect(missing.result).toBe('STATE_INVALID');
    // Without a valid state the workspace is not revealed: back to the app entry.
    expect(new URL(missing.location).pathname).toBe('/app');
    const stolen = await consent(admin.client, 'microsoft', address, { finishAs: owner.client });
    expect(stolen.result).toBe('STATE_INVALID');
    // Same user, another session (e.g. a cookie copied to another browser).
    const second = h.client();
    const login = await second.post('/auth/login', {
      email: owner.email,
      password: STRONG_PASSWORD,
    });
    expect(login.status).toBe(200);
    const otherSession = await consent(owner.client, 'microsoft', address, { finishAs: second });
    expect(otherSession.result).toBe('STATE_INVALID');
    expect(await h.prisma.inboxConnection.count({ where: { workspaceId } })).toBe(0);
  });

  it('connects: tested, tokens sealed, scopes and account stored, domain check queued (AC1)', async () => {
    const flow = await consent(owner.client, 'microsoft', address);
    expect(flow.result).toBe('connected');
    expect(flow.location).toBe(
      new URL(`/${slug}/integrations?mailbox=connected`, h.env.APP_ORIGIN).href,
    );
    const row = await mailboxRow(address);
    mailboxId = row!.id;
    expect(row).toMatchObject({
      provider: 'MICROSOFT',
      status: 'CONNECTED',
      ownerUserId: owner.id,
      dailyLimit: 30,
    });
    expect(row!.providerConnection).toMatchObject({
      provider: 'microsoft_graph',
      category: 'MAILBOX',
      status: 'ACTIVE',
      externalAccountEmail: address,
      secretHint: null,
    });
    expect(row!.providerConnection!.scopes).toEqual(
      expect.arrayContaining(['https://graph.microsoft.com/Mail.Send']),
    );
    expect(row!.providerConnection!.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    expect(row!.providerConnection!.credentialsEncrypted).not.toBeNull();

    const list = await owner.client.get(ws('/mailboxes'));
    responses.push(list.text);
    expect(list.body.items[0]).toMatchObject({
      id: mailboxId,
      provider: 'MICROSOFT',
      emailAddress: address,
      preset: null,
      smtp: null,
      username: null,
    });
    expect(await h.prisma.sendingDomain.count({ where: { workspaceId } })).toBe(1);
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId, action: 'mailbox.connected', targetId: mailboxId },
    });
    expect(audit?.metadata).toMatchObject({ provider: 'MICROSOFT' });
    // Metered through the provider wrapper.
    const calls = await h.prisma.providerCall.findMany({
      where: { workspaceId, provider: 'microsoft_graph' },
      select: { operation: true, status: true },
    });
    expect(calls).toEqual(
      expect.arrayContaining([
        { operation: 'oauth.code', status: 'SUCCESS' },
        { operation: 'mailbox.test', status: 'SUCCESS' },
      ]),
    );
  });

  it('refuses the same mailbox twice, and a second one above the plan limit', async () => {
    expect((await consent(owner.client, 'microsoft', address)).result).toBe('DUPLICATE');
    const other = await consent(owner.client, 'microsoft', `other@contoso-${tag}.example.com`);
    expect(other.result).toBe('QUOTA_EXCEEDED');
    expect(await h.prisma.inboxConnection.count({ where: { workspaceId } })).toBe(1);
    await h.prisma.workspace.update({ where: { id: workspaceId }, data: { planKey: 'growth' } });
  });

  it('a replayed callback never connects a second mailbox', async () => {
    const flow = await consent(owner.client, 'microsoft', `replay@contoso-${tag}.example.com`);
    expect(flow.result).toBe('connected');
    const again = await owner.client.get(
      flow.callbackPath!,
      withCookies(owner.client, { [COOKIE]: flow.stateCookie }),
    );
    expect(resultOf(again.headers.location as string)).not.toBe('connected');
    expect(
      await h.prisma.inboxConnection.count({
        where: { workspaceId, emailNormalized: `replay@contoso-${tag}.example.com` },
      }),
    ).toBe(1);
  });

  it('tests the mailbox, refreshing an expired token first (MBX-01 AC1)', async () => {
    const before = (await mailboxRow(address))!.providerConnection!;
    await h.prisma.providerConnection.update({
      where: { id: before.id },
      data: { tokenExpiresAt: new Date(Date.now() - 60_000) },
    });
    const res = await owner.client.post(ws(`/mailboxes/${mailboxId}/test`), {});
    responses.push(res.text);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, failure: null });
    const after = (await mailboxRow(address))!.providerConnection!;
    expect(after.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    // Microsoft rotates the refresh token: the stored secret changed.
    expect(Buffer.compare(after.credentialsEncrypted!, before.credentialsEncrypted!)).not.toBe(0);
  });

  it('a refused refresh token turns the mailbox "Reconnect needed" (MBX-01 AC2)', async () => {
    const conn = (await mailboxRow(address))!.providerConnection!;
    const db = createTenantClient(h.prisma, workspaceId);
    await h.app.get(MailboxCredentials).storeRefreshed(
      db,
      workspaceId,
      conn.id,
      {
        accessToken: fakeOAuthToken('at', address, { scenario: 'invalid' }),
        refreshToken: fakeOAuthToken('rt', address, { scenario: 'invalid' }),
        expiresAt: new Date(Date.now() - 60_000),
      },
      conn.tokenExpiresAt,
    );
    const res = await owner.client.post(ws(`/mailboxes/${mailboxId}/test`), {});
    responses.push(res.text);
    expect(res.body.ok).toBe(false);
    expect(res.body.failure).toMatchObject({ code: 'AUTH_FAILED', field: 'account' });
    expect(res.body.mailbox).toMatchObject({ status: 'DISCONNECTED', statusReason: 'AUTH_FAILED' });
    expect((await mailboxRow(address))!.providerConnection!.status).toBe('EXPIRED');
  });

  it('reconnects with the same account only (ACCOUNT_MISMATCH otherwise)', async () => {
    const wrong = await consent(owner.client, 'microsoft', `someone@contoso-${tag}.example.com`, {
      mailboxId,
    });
    expect(wrong.result).toBe('ACCOUNT_MISMATCH');
    const flow = await consent(owner.client, 'microsoft', address, { mailboxId });
    expect(flow.result).toBe('reconnected');
    const row = await mailboxRow(address);
    expect(row).toMatchObject({ status: 'CONNECTED', statusReason: null });
    expect(row!.providerConnection).toMatchObject({ status: 'ACTIVE', lastErrorCode: null });
    expect(
      await h.prisma.auditLog.count({
        where: { workspaceId, action: 'mailbox.reconnected', targetId: mailboxId },
      }),
    ).toBe(1);
  });

  it('roles: Read-only cannot start; a Member cannot reconnect the Owner’s mailbox; an Admin can', async () => {
    expect((await reader.client.get(ws('/mailboxes/oauth/microsoft/start'))).status).toBe(403);
    const memberTry = await consent(member.client, 'microsoft', address, { mailboxId });
    expect(memberTry.result).toBe('NOT_ALLOWED');
    const adminFlow = await consent(admin.client, 'microsoft', address, { mailboxId });
    expect(adminFlow.result).toBe('reconnected');
    const own = await consent(member.client, 'microsoft', `member@contoso-${tag}.example.com`);
    expect(own.result).toBe('connected');
    expect((await mailboxRow(`member@contoso-${tag}.example.com`))!.ownerUserId).toBe(member.id);
  });

  it('isolates workspaces: no start, no callback and no reconnect across them (404 / state)', async () => {
    const start = await outsider.client.get(ws('/mailboxes/oauth/microsoft/start'));
    expect(start.status).toBe(404);
    const reconnect = await outsider.client.get(
      `/workspaces/${outsiderWorkspaceId}/mailboxes/oauth/microsoft/start?mailboxId=${mailboxId}`,
    );
    expect(reconnect.status).toBe(302);
    expect(resultOf(reconnect.headers.location as string)).toBe('MAILBOX_NOT_FOUND');
    // The owner's state cookie is useless to the outsider.
    const stolen = await consent(owner.client, 'microsoft', address, { finishAs: outsider.client });
    expect(stolen.result).toBe('STATE_INVALID');
    const providers = await outsider.client.get(ws('/mailboxes/oauth/providers'));
    expect(providers.status).toBe(404);
  });
});

describe('connect a Gmail mailbox (MBX-03)', () => {
  const listed = `team.${tag}@gmail-test.example`;
  const unlisted = `nope.${tag}@gmail-test.example`;

  it('sends users outside the test list to the app-password path (AC1)', async () => {
    settings.gmailTestUsers = [owner.email, listed];
    const flow = await consent(member.client, 'google', listed);
    expect(flow.result).toBe('GMAIL_NOT_ALLOWED');
    expect(new URL(flow.location).pathname).toBe(`/${slug}/integrations`);
  });

  it('refuses a Gmail address outside the test list and revokes what was granted', async () => {
    settings.gmailTestUsers = [owner.email, listed];
    const flow = await consent(owner.client, 'google', unlisted);
    expect(flow.result).toBe('GMAIL_NOT_ALLOWED');
    expect(await mailboxRow(unlisted)).toBeNull();
    expect(
      await h.prisma.providerCall.count({
        where: { workspaceId, provider: 'google_gmail', operation: 'oauth.revoke' },
      }),
    ).toBeGreaterThan(0);
  });

  it('connects a listed Gmail mailbox with the sync cursor at the current historyId', async () => {
    settings.gmailTestUsers = [owner.email, listed];
    const flow = await consent(owner.client, 'google', listed);
    expect(flow.result).toBe('connected');
    const row = await mailboxRow(listed);
    expect(row).toMatchObject({ provider: 'GOOGLE', status: 'CONNECTED' });
    expect(row!.syncCursor).toEqual({ historyId: '482193' });
    expect(row!.providerConnection).toMatchObject({
      provider: 'google_gmail',
      externalAccountId: listed,
    });
  });

  it('disconnect deletes the tokens and revokes them at Google', async () => {
    const row = (await mailboxRow(listed))!;
    const revokesBefore = await h.prisma.providerCall.count({
      where: { workspaceId, provider: 'google_gmail', operation: 'oauth.revoke' },
    });
    const res = await owner.client.delete(ws(`/mailboxes/${row.id}`));
    expect(res.status).toBe(204);
    const conn = await h.prisma.providerConnection.findUniqueOrThrow({
      where: { id: row.providerConnectionId! },
    });
    expect(conn).toMatchObject({ status: 'REVOKED', credentialsEncrypted: null });
    expect(
      await h.prisma.providerCall.count({
        where: { workspaceId, provider: 'google_gmail', operation: 'oauth.revoke' },
      }),
    ).toBe(revokesBefore + 1);
  });
});

describe('member removal (WS-04 AC2)', () => {
  it('pauses the member’s mailboxes through the status machine and passes them to the Owner', async () => {
    const address = `member@contoso-${tag}.example.com`;
    const row = (await mailboxRow(address))!;
    expect(row.ownerUserId).toBe(member.id);
    const membership = await h.prisma.workspaceMember.findFirstOrThrow({
      where: { workspaceId, userId: member.id },
    });
    const res = await owner.client.delete(ws(`/members/${membership.id}`));
    expect(res.status).toBe(204);
    const after = (await mailboxRow(address))!;
    expect(after).toMatchObject({
      ownerUserId: owner.id,
      status: 'PAUSED',
      statusReason: 'OWNER_REMOVED',
    });
    expect(after.providerConnection!.ownerUserId).toBe(owner.id);
    expect(
      await h.prisma.auditLog.findFirst({
        where: { workspaceId, action: 'mailbox.status_changed', targetId: row.id },
        orderBy: { createdAt: 'desc' },
      }),
    ).toMatchObject({ actorUserId: owner.id, metadata: expect.objectContaining({ to: 'PAUSED' }) });
    expect(
      await h.prisma.auditLog.findFirst({ where: { workspaceId, action: 'member.removed' } }),
    ).toMatchObject({ metadata: expect.objectContaining({ mailboxesReassigned: 1 }) });
  });
});

describe('secrets', () => {
  it('no token ever appears in a response or an audit row', async () => {
    const db = createTenantClient(h.prisma, workspaceId);
    const connections = await h.prisma.providerConnection.findMany({
      where: { workspaceId, category: 'MAILBOX', revokedAt: null },
      select: { id: true },
    });
    const tokens: string[] = [];
    for (const c of connections) {
      const opened = await h.app.get(MailboxCredentials).openOAuth(db, workspaceId, c.id);
      if (opened)
        tokens.push(opened.accessToken, ...(opened.refreshToken ? [opened.refreshToken] : []));
    }
    expect(tokens.length).toBeGreaterThan(0);
    const audits = JSON.stringify(
      await h.prisma.auditLog.findMany({ where: { workspaceId }, select: { metadata: true } }),
    );
    for (const token of tokens) {
      for (const text of responses) expect(text).not.toContain(token);
      expect(audits).not.toContain(token);
    }
  });
});
