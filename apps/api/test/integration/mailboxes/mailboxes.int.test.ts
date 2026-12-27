/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD MBX-02, MBX-04, MBX-05, MBX-06 (P3.1a, ADR-0053): connect SMTP/IMAP mailboxes against the
// fake provider, mapped errors, plan limit, settings and ramp-up, pause/resume, reconnect, the
// DNS checks with the fake resolver, permissions per role and isolation between workspaces.
// Passwords are write-only: none may ever come back in a response or an audit row.
import { randomBytes } from 'node:crypto';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import {
  FakeMailboxProvider,
  FakeMailDnsResolver,
  MAIL_DNS_RESOLVER,
  MAILBOX_PROVIDER,
  QueueRegistry,
} from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let workspaceId: string;
let outsiderWorkspaceId: string;
let fake: FakeMailboxProvider;
let dns: FakeMailDnsResolver;

const tag = randomBytes(3).toString('hex');
const ws = (path = '') => `/workspaces/${workspaceId}${path}`;
const sentPasswords: string[] = [];
const responses: string[] = [];

function password(prefix = 'fake_ok'): string {
  const p = `${prefix}_${randomBytes(10).toString('hex')}`;
  sentPasswords.push(p);
  return p;
}
function seen<T extends { text?: string }>(res: T): T {
  if (res.text) responses.push(res.text);
  return res;
}
function connectBody(address: string, pass = password(), preset = 'generic') {
  return {
    preset,
    emailAddress: address,
    displayName: 'Sales Team',
    smtp: { host: 'smtp.mailhost-test.com', port: 587, security: 'STARTTLS' },
    imap: { host: 'imap.mailhost-test.com', port: 993, security: 'TLS' },
    username: address,
    password: pass,
  };
}

beforeAll(async () => {
  h = await Harness.create({ INTEGRATIONS_MODE: 'fake' });
  fake = h.app.get(MAILBOX_PROVIDER);
  dns = h.app.get(MAIL_DNS_RESOLVER);
  owner = await h.verifiedUser('mbx-owner');
  workspaceId = await h.createWorkspace(owner.client, 'Mailbox Co');
  await h.allowSeats(workspaceId, 10);
  admin = await h.addMember(owner.client, workspaceId, 'ADMIN', 'mbx-admin');
  member = await h.addMember(owner.client, workspaceId, 'MEMBER', 'mbx-member');
  reader = await h.addMember(owner.client, workspaceId, 'READ_ONLY', 'mbx-reader');
  outsider = await h.verifiedUser('mbx-outsider');
  outsiderWorkspaceId = await h.createWorkspace(outsider.client, 'Outsider Co');
});

afterAll(async () => {
  await h?.close();
});

describe('connect an SMTP/IMAP mailbox (MBX-02)', () => {
  let mailboxId: string;
  const address = `sales@healthy-${tag}.example.com`;

  it('starts with no mailboxes and the trial plan limit', async () => {
    const res = seen(await reader.client.get(ws('/mailboxes')));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [], usage: { used: 0, limit: 1 } });
  });

  it.each([
    ['fake_invalid', 'AUTH_FAILED', '/password'],
    ['fake_apppassword', 'APP_PASSWORD_REQUIRED', '/password'],
    ['fake_tls', 'TLS_ERROR', '/smtp/port'],
    ['fake_unreachable', 'HOST_UNREACHABLE', '/imap/host'],
  ])('maps %s to %s on %s and stores nothing (AC2)', async (prefix, reason, pointer) => {
    const res = seen(
      await owner.client.post(ws('/mailboxes'), connectBody(address, password(prefix))),
    );
    expect(res.status).toBe(422);
    expect(res.body.reason).toBe(reason);
    expect(res.body.errors).toEqual([expect.objectContaining({ pointer })]);
    expect(await h.prisma.inboxConnection.count({ where: { workspaceId } })).toBe(0);
    expect(
      await h.prisma.providerConnection.count({ where: { workspaceId, category: 'MAILBOX' } }),
    ).toBe(0);
  });

  it('validates hosts, ports and security (no IP literals, TLS required)', async () => {
    const ip = await owner.client.post(ws('/mailboxes'), {
      ...connectBody(address),
      smtp: { host: '10.0.0.1', port: 587, security: 'STARTTLS' },
    });
    expect(ip.status).toBe(400);
    const plain = await owner.client.post(ws('/mailboxes'), {
      ...connectBody(address),
      imap: { host: 'imap.mailhost-test.com', port: 143, security: 'NONE' },
    });
    expect(plain.status).toBe(400);
  });

  it('connects, stores the password encrypted and never returns it (AC1, AC3)', async () => {
    const pass = password();
    const res = seen(await owner.client.post(ws('/mailboxes'), connectBody(address, pass)));
    expect(res.status).toBe(201);
    mailboxId = res.body.id;
    expect(res.body).toMatchObject({
      emailAddress: address,
      displayName: 'Sales Team',
      provider: 'SMTP_IMAP',
      preset: 'generic',
      status: 'CONNECTED',
      statusReason: null,
      dailyLimit: 30,
      // MBX-05 AC2: day one of the ramp-up.
      effectiveDailyLimit: 5,
      rampingUp: true,
      minIntervalSeconds: 120,
      sentToday: 0,
      username: address,
      domain: `healthy-${tag}.example.com`,
      owner: { id: owner.id },
      canManage: true,
      smtp: { host: 'smtp.mailhost-test.com', port: 587, security: 'STARTTLS' },
    });
    expect(res.text).not.toContain(pass);
    expect(res.body).not.toHaveProperty('password');

    const row = await h.prisma.inboxConnection.findFirstOrThrow({
      where: { id: mailboxId, workspaceId },
      select: { providerConnectionId: true, syncCursor: true, emailNormalized: true },
    });
    expect(row.syncCursor).toEqual({
      inbox: { uidValidity: '1', uidNext: 101 },
      sentFolder: 'Sent',
    });
    const conn = await h.prisma.providerConnection.findFirstOrThrow({
      where: { id: row.providerConnectionId!, workspaceId },
    });
    expect(conn).toMatchObject({ category: 'MAILBOX', provider: 'smtp_imap', status: 'ACTIVE' });
    expect(conn.secretHint).toBeNull();
    expect(Buffer.from(conn.credentialsEncrypted!).toString('utf8')).not.toContain(pass);
    expect(JSON.stringify(conn.config)).not.toContain(pass);

    const audit = await h.prisma.auditLog.findFirstOrThrow({
      where: { workspaceId, action: 'mailbox.connected', targetId: mailboxId },
    });
    expect(audit.metadata).toMatchObject({ provider: 'SMTP_IMAP', preset: 'generic' });
    expect(JSON.stringify(audit.metadata)).not.toContain(address);
  });

  it('queues the DNS check of the domain on connect (MBX-04 AC2)', async () => {
    const domain = await h.prisma.sendingDomain.findFirstOrThrow({
      where: { workspaceId, domain: `healthy-${tag}.example.com` },
    });
    const jobs = await h.app
      .get(QueueRegistry)
      .get(QUEUE_NAMES.maintenance)
      .getJobs(['waiting', 'delayed', 'prioritized']);
    const job = jobs.find(
      (j) => j.name === JOB_NAMES.domainDnsCheck && j.data.entity.id === domain.id,
    );
    expect(job?.data).toMatchObject({ workspaceId, entity: { type: 'sending_domain' } });
    // Ids only in the payload.
    expect(JSON.stringify(job?.data)).not.toContain('@');
    await job?.remove();
  });

  it('refuses the same address twice', async () => {
    const res = await owner.client.post(ws('/mailboxes'), connectBody(address.toUpperCase()));
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe('DUPLICATE');
  });

  it('stops at the plan limit, and a disconnected mailbox frees the slot', async () => {
    const second = `ops@healthy-${tag}.example.com`;
    const blocked = await owner.client.post(ws('/mailboxes'), connectBody(second));
    expect(blocked.status).toBe(402);
    expect(blocked.body.code).toBe('QUOTA_EXCEEDED');
    expect(blocked.body.limit).toEqual({ key: 'mailboxes', used: 1, limit: 1 });

    const removed = await owner.client.delete(ws(`/mailboxes/${mailboxId}`));
    expect(removed.status).toBe(204);
    const conn = await h.prisma.inboxConnection.findFirstOrThrow({
      where: { id: mailboxId, workspaceId },
      select: {
        deletedAt: true,
        providerConnection: { select: { credentialsEncrypted: true, revokedAt: true } },
      },
    });
    // Crypto-shredded: the ciphertext is gone.
    expect(conn.deletedAt).not.toBeNull();
    expect(conn.providerConnection).toMatchObject({ credentialsEncrypted: null });
    expect(conn.providerConnection?.revokedAt).not.toBeNull();
    expect((await owner.client.get(ws(`/mailboxes/${mailboxId}`))).status).toBe(404);

    const again = seen(await owner.client.post(ws('/mailboxes'), connectBody(address)));
    expect(again.status).toBe(201);
    mailboxId = again.body.id;
  });

  it('requires a verified email and the connect permission', async () => {
    const res = await reader.client.post(
      ws('/mailboxes'),
      connectBody(`r@healthy-${tag}.example.com`),
    );
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
  });
});

describe('settings, status and reconnect (MBX-05, MBX-06)', () => {
  let ownerBox: string;
  let memberBox: string;

  beforeAll(async () => {
    await h.prisma.workspace.update({ where: { id: workspaceId }, data: { planKey: 'growth' } });
    const list = await owner.client.get(ws('/mailboxes'));
    ownerBox = list.body.items[0].id;
    const res = seen(
      await member.client.post(ws('/mailboxes'), connectBody(`member@partial-${tag}.example.com`)),
    );
    expect(res.status).toBe(201);
    memberBox = res.body.id;
  });

  it('needs the acknowledgement above 50 a day, audits it, and refuses more than 100 (AC3)', async () => {
    const warned = await owner.client.patch(ws(`/mailboxes/${ownerBox}`), { dailyLimit: 60 });
    expect(warned.status).toBe(422);
    expect(warned.body.reason).toBe('HIGH_LIMIT_NOT_ACKNOWLEDGED');
    expect(warned.body.errors[0].pointer).toBe('/dailyLimit');

    const ok = await owner.client.patch(ws(`/mailboxes/${ownerBox}`), {
      dailyLimit: 60,
      acknowledgeHighLimit: true,
      minIntervalSeconds: 180,
      signatureText: 'Best,\nSales',
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({
      dailyLimit: 60,
      effectiveDailyLimit: 5,
      minIntervalSeconds: 180,
      signatureText: 'Best,\nSales',
    });
    const ack = await h.prisma.auditLog.findFirstOrThrow({
      where: { workspaceId, action: 'mailbox.high_limit_acknowledged', targetId: ownerBox },
    });
    expect(ack).toMatchObject({
      actorUserId: owner.id,
      metadata: { dailyLimit: 60, previous: 30 },
    });

    const tooHigh = await owner.client.patch(ws(`/mailboxes/${ownerBox}`), {
      dailyLimit: 101,
      acknowledgeHighLimit: true,
    });
    expect(tooHigh.status).toBe(400);
    const tooFast = await owner.client.patch(ws(`/mailboxes/${ownerBox}`), {
      minIntervalSeconds: 10,
    });
    expect(tooFast.status).toBe(400);
  });

  it('pauses and resumes, with the reason shown and audited', async () => {
    const paused = await owner.client.post(ws(`/mailboxes/${ownerBox}/pause`), {});
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ status: 'PAUSED', statusReason: 'MANUAL' });
    const resumed = await owner.client.post(ws(`/mailboxes/${ownerBox}/resume`), {});
    expect(resumed.body).toMatchObject({ status: 'CONNECTED', statusReason: null });
    const changes = await h.prisma.auditLog.count({
      where: { workspaceId, action: 'mailbox.status_changed', targetId: ownerBox },
    });
    expect(changes).toBe(2);
  });

  it('marks a refused login "Reconnect needed" and reconnects only with a working password', async () => {
    fake.setOutcome(ownerBox, { ok: false, server: 'smtp', code: 'AUTH_FAILED' });
    const tested = seen(await owner.client.post(ws(`/mailboxes/${ownerBox}/test`), {}));
    expect(tested.status).toBe(200);
    expect(tested.body).toMatchObject({
      ok: false,
      failure: { code: 'AUTH_FAILED', field: 'password' },
      mailbox: { status: 'DISCONNECTED', statusReason: 'AUTH_FAILED' },
    });
    expect(tested.body.mailbox.health.lastErrorCode).toBe('AUTH_FAILED');

    const pause = await owner.client.post(ws(`/mailboxes/${ownerBox}/pause`), {});
    expect(pause.status).toBe(409);
    fake.setOutcome(ownerBox, null);

    const bad = seen(
      await owner.client.put(ws(`/mailboxes/${ownerBox}/credentials`), {
        password: password('fake_invalid'),
      }),
    );
    expect(bad.status).toBe(422);
    const still = await owner.client.get(ws(`/mailboxes/${ownerBox}`));
    expect(still.body.status).toBe('DISCONNECTED');

    const good = seen(
      await owner.client.put(ws(`/mailboxes/${ownerBox}/credentials`), { password: password() }),
    );
    expect(good.status).toBe(200);
    expect(good.body).toMatchObject({ status: 'CONNECTED', statusReason: null });
    // The ramp-up is not restarted by a reconnect, and settings stay.
    expect(good.body).toMatchObject({ dailyLimit: 60, effectiveDailyLimit: 5 });
    const ok = await owner.client.post(ws(`/mailboxes/${ownerBox}/test`), {});
    expect(ok.body).toMatchObject({ ok: true, failure: null, mailbox: { status: 'CONNECTED' } });
  });

  it('lets Members manage only their own mailboxes; Admins manage all; Read-only nothing', async () => {
    const list = await member.client.get(ws('/mailboxes'));
    const mine = list.body.items.find((m: { id: string }) => m.id === memberBox);
    const theirs = list.body.items.find((m: { id: string }) => m.id === ownerBox);
    expect(mine.canManage).toBe(true);
    expect(theirs.canManage).toBe(false);

    expect((await member.client.post(ws(`/mailboxes/${ownerBox}/pause`), {})).status).toBe(403);
    expect(
      (await member.client.patch(ws(`/mailboxes/${ownerBox}`), { dailyLimit: 10 })).status,
    ).toBe(403);
    expect((await member.client.delete(ws(`/mailboxes/${ownerBox}`))).status).toBe(403);
    expect((await member.client.post(ws(`/mailboxes/${memberBox}/pause`), {})).status).toBe(200);

    const adminResume = await admin.client.post(ws(`/mailboxes/${memberBox}/resume`), {});
    expect(adminResume.status).toBe(200);
    expect(adminResume.body.canManage).toBe(true);

    expect((await reader.client.get(ws(`/mailboxes/${memberBox}`))).status).toBe(200);
    expect((await reader.client.post(ws(`/mailboxes/${memberBox}/test`), {})).status).toBe(403);
    expect((await reader.client.post(ws(`/mailboxes/${memberBox}/pause`), {})).status).toBe(403);
  });
});

describe('sending-domain checks (MBX-04)', () => {
  it('stores Pass/Fail/Missing per record with problems, and passes a healthy domain', async () => {
    const list = await owner.client.get(ws('/sending-domains'));
    expect(list.status).toBe(200);
    const healthy = list.body.items.find((d: { domain: string }) =>
      d.domain.startsWith('healthy-'),
    );
    const partial = list.body.items.find((d: { domain: string }) =>
      d.domain.startsWith('partial-'),
    );

    const checked = await owner.client.post(ws(`/sending-domains/${healthy.id}/check`), {});
    expect(checked.status).toBe(200);
    // The generic preset has no documented include, so SPF passes with an advisory.
    expect(checked.body).toMatchObject({
      spfStatus: 'PASS',
      dkimStatus: 'PASS',
      dmarcStatus: 'PASS',
      mxStatus: 'PASS',
      dmarcPolicy: 'reject',
      readyToSend: true,
      managedBy: null,
    });
    expect(checked.body.details.dkim.selector).toBe('google');
    expect(checked.body.lastCheckedAt).not.toBeNull();

    const p = await member.client.post(ws(`/sending-domains/${partial.id}/check`), {});
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({
      spfStatus: 'PASS',
      dkimStatus: 'MISSING',
      dmarcStatus: 'PASS',
      dmarcPolicy: 'none',
      readyToSend: false,
    });
    expect(p.body.details.dkim.problems[0].code).toBe('DKIM_MISSING');
    expect(p.body.details.dmarc.advisories[0].code).toBe('DMARC_POLICY_NONE');
  });

  it('fails a domain without SPF, DKIM or DMARC', async () => {
    const domainName = `bare-${tag}.example.com`;
    dns.set('txt', domainName, []);
    const res = await owner.client.post(ws('/mailboxes'), connectBody(`team@${domainName}`));
    expect(res.status).toBe(201);
    const checked = await owner.client.post(
      ws(`/sending-domains/${res.body.sendingDomainId}/check`),
      {},
    );
    expect(checked.body).toMatchObject({
      spfStatus: 'MISSING',
      dkimStatus: 'MISSING',
      dmarcStatus: 'MISSING',
      mxStatus: 'PASS',
      readyToSend: false,
    });
  });

  it('marks consumer domains as managed by the provider (no fix steps)', async () => {
    const res = await admin.client.post(
      ws('/mailboxes'),
      connectBody(`mbx-${tag}@gmail.com`, password(), 'gmail'),
    );
    expect(res.status).toBe(201);
    const checked = await admin.client.post(
      ws(`/sending-domains/${res.body.sendingDomainId}/check`),
      {},
    );
    expect(checked.body).toMatchObject({
      domain: 'gmail.com',
      managedBy: 'Google',
      spfStatus: 'PASS',
      dkimStatus: 'PASS',
      dmarcStatus: 'PASS',
      readyToSend: true,
    });
  });

  it('lets only domain managers edit DKIM selectors; mailbox owners may re-check their own', async () => {
    const list = await owner.client.get(ws('/sending-domains'));
    const healthy = list.body.items.find((d: { domain: string }) =>
      d.domain.startsWith('healthy-'),
    );
    expect(
      (await member.client.patch(ws(`/sending-domains/${healthy.id}`), { dkimSelectors: ['x1'] }))
        .status,
    ).toBe(403);
    // The member has no mailbox on this domain.
    expect((await member.client.post(ws(`/sending-domains/${healthy.id}/check`), {})).status).toBe(
      403,
    );
    const updated = await admin.client.patch(ws(`/sending-domains/${healthy.id}`), {
      dkimSelectors: ['Mail2024', 'mail2024'],
    });
    expect(updated.status).toBe(200);
    expect(updated.body.dkimSelectors).toEqual(['mail2024']);
    const bad = await admin.client.patch(ws(`/sending-domains/${healthy.id}`), {
      dkimSelectors: ['bad selector'],
    });
    expect(bad.status).toBe(400);
  });
});

describe('isolation between workspaces', () => {
  it('returns 404 for another workspace’s mailboxes and domains on every route', async () => {
    const list = await owner.client.get(ws('/mailboxes'));
    const mailboxId = list.body.items[0].id;
    const domainId = list.body.items[0].sendingDomainId;
    const other = (p: string) => `/workspaces/${outsiderWorkspaceId}${p}`;
    const attempts = [
      outsider.client.get(other(`/mailboxes/${mailboxId}`)),
      outsider.client.post(other(`/mailboxes/${mailboxId}/test`), {}),
      outsider.client.put(other(`/mailboxes/${mailboxId}/credentials`), { password: password() }),
      outsider.client.patch(other(`/mailboxes/${mailboxId}`), { dailyLimit: 10 }),
      outsider.client.post(other(`/mailboxes/${mailboxId}/pause`), {}),
      outsider.client.post(other(`/mailboxes/${mailboxId}/resume`), {}),
      outsider.client.delete(other(`/mailboxes/${mailboxId}`)),
      outsider.client.post(other(`/sending-domains/${domainId}/check`), {}),
      outsider.client.patch(other(`/sending-domains/${domainId}`), { dkimSelectors: [] }),
      // Workspace A's paths with B's session: the tenant guard answers 404 too.
      outsider.client.get(ws(`/mailboxes/${mailboxId}`)),
      outsider.client.get(ws('/mailboxes')),
      outsider.client.get(ws('/sending-domains')),
    ];
    for (const res of await Promise.all(attempts)) expect(res.status).toBe(404);
    const theirs = await outsider.client.get(other('/mailboxes'));
    expect(theirs.body.items).toEqual([]);
    const theirDomains = await outsider.client.get(other('/sending-domains'));
    expect(theirDomains.body.items).toEqual([]);
  });

  it('never returned a password in any response or audit row', async () => {
    const audits = await h.prisma.auditLog.findMany({ where: { workspaceId } });
    const everything = [...responses, JSON.stringify(audits)].join('\n');
    for (const p of sentPasswords) expect(everything).not.toContain(p);
  });
});
