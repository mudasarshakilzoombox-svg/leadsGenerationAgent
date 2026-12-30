// PRD MBX-01, MBX-04 and MBX-06 (P3.1a, P3.1b; ADR-0053, ADR-0054) through the real `maintenance`
// queue: the DNS check job stores its results, the health check turns an authentication failure
// into DISCONNECTED and emails the mailbox owner and the workspace Owner, an expired throttle pause
// resumes, and OAuth tokens are refreshed ahead of expiry (a refused refresh token disconnects).
import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  CaptureSystemMailer,
  createTenantClient,
  FakeMailboxProvider,
  fakeOAuthToken,
  loadWorkerEnv,
  MAILBOX_PROVIDER,
  MailboxCredentials,
  MailboxJobs,
  PrismaService,
  ReconcilerRunner,
  SYSTEM_MAILER,
  syncCatalogs,
} from '@lga/core';
import { sleep } from '@lga/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';

describe('mailbox jobs against real infrastructure', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  const mailer = new CaptureSystemMailer();
  const suffix = randomBytes(4).toString('hex');
  const ownerEmail = `mbx-owner-${suffix}@mbx-it.test`;
  const memberEmail = `mbx-member-${suffix}@mbx-it.test`;
  let workspaceId: string;
  let ownerId: string;
  let memberId: string;

  beforeAll(async () => {
    const env = loadWorkerEnv({
      ...process.env,
      APP_ENV: 'test',
      LOG_LEVEL: 'warn',
      INTEGRATIONS_MODE: 'fake',
      HEARTBEAT_INTERVAL_MS: '60000',
    });
    const moduleRef = await Test.createTestingModule({
      imports: [WorkerModule.forRoot(env, { healthServer: false })],
    })
      .overrideProvider(SYSTEM_MAILER)
      .useValue(mailer)
      .compile();
    app = moduleRef;
    await app.init();
    prisma = app.get(PrismaService);
    await syncCatalogs(prisma);

    const owner = await prisma.user.create({
      data: { email: ownerEmail, emailNormalized: ownerEmail, name: 'Owner' },
    });
    const member = await prisma.user.create({
      data: { email: memberEmail, emailNormalized: memberEmail, name: 'Member' },
    });
    ownerId = owner.id;
    memberId = member.id;
    const ws = await prisma.workspace.create({
      data: { name: 'Mailbox jobs', slug: `mbx-it-${suffix}`, planKey: 'growth' },
    });
    workspaceId = ws.id;
    await prisma.workspaceMember.createMany({
      data: [
        { workspaceId, userId: ownerId, roleKey: 'OWNER' },
        { workspaceId, userId: memberId, roleKey: 'MEMBER' },
      ],
    });
  });

  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, memberId] } } });
    await app.close();
  });

  async function mailbox(
    domain: string,
    over: { status?: 'CONNECTED' | 'PAUSED'; statusReason?: string; health?: object } = {},
  ) {
    const db = createTenantClient(prisma, workspaceId);
    const connectionId = randomUUID();
    const address = `sam-${randomBytes(3).toString('hex')}@${domain}`;
    await app.get(MailboxCredentials).create(db, {
      id: connectionId,
      workspaceId,
      ownerUserId: memberId,
      config: {
        preset: 'gmail',
        smtp: { host: 'smtp.gmail.com', port: 465, security: 'TLS' },
        imap: { host: 'imap.gmail.com', port: 993, security: 'TLS' },
        username: address,
      },
      password: 'fake_ok_password',
    });
    const sendingDomain = await prisma.sendingDomain.upsert({
      where: { workspaceId_domain: { workspaceId, domain } },
      create: { workspaceId, domain },
      update: {},
    });
    const row = await prisma.inboxConnection.create({
      data: {
        workspaceId,
        ownerUserId: memberId,
        providerConnectionId: connectionId,
        sendingDomainId: sendingDomain.id,
        provider: 'SMTP_IMAP',
        emailAddress: address,
        emailNormalized: address,
        status: over.status ?? 'CONNECTED',
        statusReason: over.statusReason ?? null,
        health: over.health ?? {},
      },
    });
    return { id: row.id, sendingDomainId: sendingDomain.id };
  }

  const ref = () => ({ workspaceId, actorUserId: null, requestId: `it-mbx-${randomUUID()}` });

  /** An OAuth mailbox owned by the member, with the given tokens (ADR-0054). */
  async function oauthMailbox(
    provider: 'MICROSOFT' | 'GOOGLE',
    opts: { scenario?: 'ok' | 'invalid'; expiresInMs: number },
  ) {
    const db = createTenantClient(prisma, workspaceId);
    const connectionId = randomUUID();
    const domain = `oauth-${suffix}.example`;
    const address = `rep-${randomBytes(3).toString('hex')}@${domain}`;
    await app.get(MailboxCredentials).createOAuth(db, {
      id: connectionId,
      workspaceId,
      ownerUserId: memberId,
      provider: provider === 'MICROSOFT' ? 'microsoft_graph' : 'google_gmail',
      accessToken: fakeOAuthToken('at', address, { scenario: opts.scenario ?? 'ok' }),
      refreshToken: fakeOAuthToken('rt', address, { scenario: opts.scenario ?? 'ok' }),
      expiresAt: new Date(Date.now() + opts.expiresInMs),
      scopes: [],
      externalAccountId: address,
      externalAccountEmail: address,
    });
    const sendingDomain = await prisma.sendingDomain.upsert({
      where: { workspaceId_domain: { workspaceId, domain } },
      create: { workspaceId, domain },
      update: {},
    });
    const row = await prisma.inboxConnection.create({
      data: {
        workspaceId,
        ownerUserId: memberId,
        providerConnectionId: connectionId,
        sendingDomainId: sendingDomain.id,
        provider,
        emailAddress: address,
        emailNormalized: address,
        status: 'CONNECTED',
        health: {},
      },
    });
    return { id: row.id, connectionId, address };
  }

  async function until<T>(read: () => Promise<T>, done: (v: T) => boolean): Promise<T> {
    let value = await read();
    for (let i = 0; i < 120 && !done(value); i++) {
      await sleep(250);
      value = await read();
    }
    return value;
  }

  it('domain.dns-check stores SPF, DKIM, DMARC and MX results (MBX-04)', async () => {
    const { sendingDomainId } = await mailbox(`healthy-${suffix}.example`);
    await app.get(MailboxJobs).enqueueDnsCheck(ref(), sendingDomainId);

    let checked = null;
    for (let i = 0; i < 80 && !checked; i++) {
      await sleep(250);
      checked = await prisma.sendingDomain.findFirst({
        where: { id: sendingDomainId, workspaceId, lastCheckedAt: { not: null } },
      });
    }
    expect(checked).toMatchObject({
      spfStatus: 'PASS',
      dkimStatus: 'PASS',
      dmarcStatus: 'PASS',
      mxStatus: 'PASS',
    });
    expect(checked?.checkDetails).toMatchObject({ schemaVersion: 1, managedBy: null });
  });

  it('mailbox.health-check: an auth failure disconnects and emails the owner and the Owner (MBX-06)', async () => {
    const { id } = await mailbox(`partial-${suffix}.example`);
    const fake = app.get<FakeMailboxProvider>(MAILBOX_PROVIDER);
    fake.setOutcome(id, { ok: false, server: 'imap', code: 'AUTH_FAILED' });
    try {
      await app.get(MailboxJobs).enqueueHealthCheck(ref(), id, `it-${randomUUID()}`);
      let row = null;
      for (let i = 0; i < 80 && row?.status !== 'DISCONNECTED'; i++) {
        await sleep(250);
        row = await prisma.inboxConnection.findFirst({ where: { id, workspaceId } });
      }
      expect(row).toMatchObject({ status: 'DISCONNECTED', statusReason: 'AUTH_FAILED' });
      expect(row?.health).toMatchObject({ lastErrorCode: 'AUTH_FAILED' });
      expect(
        await prisma.auditLog.findFirst({
          where: { workspaceId, action: 'mailbox.status_changed', targetId: id },
        }),
      ).toMatchObject({ actorUserId: null });

      for (
        let i = 0;
        i < 80 && (mailer.to(ownerEmail).length === 0 || mailer.to(memberEmail).length === 0);
        i++
      ) {
        await sleep(250);
      }
      for (const to of [ownerEmail, memberEmail]) {
        const sent = mailer.to(to).filter((m) => m.template === 'mailbox.attention');
        expect(sent).toHaveLength(1);
        expect(sent[0]!.text).toContain('Reconnect needed');
        expect(sent[0]!.text).toContain(`/mbx-it-${suffix}/integrations`);
        // Never the password.
        expect(sent[0]!.text).not.toContain('fake_ok_password');
      }
      // The provider connection records the failure.
      const connection = await prisma.providerConnection.findFirst({
        where: { workspaceId, category: 'MAILBOX', lastErrorCode: 'AUTH_FAILED' },
      });
      expect(connection).not.toBeNull();
    } finally {
      fake.setOutcome(id, null);
    }
  });

  it('resumes an expired throttle pause, keeps one that has not expired', async () => {
    const expired = await mailbox(`bare-${suffix}.example`, {
      status: 'PAUSED',
      statusReason: 'THROTTLED',
      health: { pausedUntil: new Date(Date.now() - 60_000).toISOString() },
    });
    const pending = await mailbox(`bare-${suffix}.example`, {
      status: 'PAUSED',
      statusReason: 'THROTTLED',
      health: { pausedUntil: new Date(Date.now() + 3_600_000).toISOString() },
    });
    await app.get(ReconcilerRunner).sweep(['mailbox-throttle-resume']);

    expect(
      await prisma.inboxConnection.findFirst({ where: { id: expired.id, workspaceId } }),
    ).toMatchObject({ status: 'CONNECTED', statusReason: null });
    expect(
      await prisma.inboxConnection.findFirst({ where: { id: pending.id, workspaceId } }),
    ).toMatchObject({ status: 'PAUSED', statusReason: 'THROTTLED' });
  });
  it('refreshes OAuth tokens ahead of expiry, and leaves fresh ones alone (MBX-01)', async () => {
    const due = await oauthMailbox('MICROSOFT', { expiresInMs: 5 * 60_000 });
    const fresh = await oauthMailbox('GOOGLE', { expiresInMs: 50 * 60_000 });
    const freshBefore = await prisma.providerConnection.findUniqueOrThrow({
      where: { id: fresh.connectionId },
    });
    await app.get(ReconcilerRunner).sweep(['mailbox-token-refresh-due']);
    const refreshed = await until(
      () => prisma.providerConnection.findUniqueOrThrow({ where: { id: due.connectionId } }),
      (c) => c.tokenExpiresAt!.getTime() > Date.now() + 30 * 60_000,
    );
    expect(refreshed.status).toBe('ACTIVE');
    expect(refreshed.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 30 * 60_000);
    expect(
      await prisma.providerCall.count({
        where: { workspaceId, providerConnectionId: due.connectionId, operation: 'oauth.refresh' },
      }),
    ).toBe(1);
    const freshAfter = await prisma.providerConnection.findUniqueOrThrow({
      where: { id: fresh.connectionId },
    });
    expect(freshAfter.tokenExpiresAt).toEqual(freshBefore.tokenExpiresAt);
    expect(
      await prisma.inboxConnection.findFirst({ where: { id: due.id, workspaceId } }),
    ).toMatchObject({ status: 'CONNECTED' });
  });

  it('a refused refresh token (invalid_grant) disconnects and emails both owners (MBX-01 AC2)', async () => {
    mailer.clear();
    const before = mailer.to(ownerEmail).filter((m) => m.template === 'mailbox.attention').length;
    const box = await oauthMailbox('GOOGLE', { scenario: 'invalid', expiresInMs: 60_000 });
    await app.get(ReconcilerRunner).sweep(['mailbox-token-refresh-due']);
    const row = await until(
      () => prisma.inboxConnection.findFirst({ where: { id: box.id, workspaceId } }),
      (r) => r?.status === 'DISCONNECTED',
    );
    expect(row).toMatchObject({ status: 'DISCONNECTED', statusReason: 'AUTH_FAILED' });
    expect(
      await prisma.providerConnection.findUniqueOrThrow({ where: { id: box.connectionId } }),
    ).toMatchObject({ status: 'EXPIRED', lastErrorCode: 'PROVIDER_INVALID_GRANT' });
    await until(
      () =>
        Promise.resolve(
          mailer.to(ownerEmail).filter((m) => m.template === 'mailbox.attention').length,
        ),
      (n) => n > before,
    );
    const sent = mailer.to(ownerEmail).filter((m) => m.template === 'mailbox.attention');
    expect(sent.length).toBe(before + 1);
    expect(sent.at(-1)!.text).toContain('Reconnect needed');
    // The two owners are emailed one after the other: wait for the second one too.
    const toMember = await until(
      () =>
        Promise.resolve(
          mailer.to(memberEmail).filter((m) => m.template === 'mailbox.attention').length,
        ),
      (n) => n > 0,
    );
    expect(toMember).toBeGreaterThan(0);
    // An EXPIRED connection is not refreshed again until the user consents.
    await app.get(ReconcilerRunner).sweep(['mailbox-token-refresh-due']);
    expect(
      await prisma.providerCall.count({
        where: { workspaceId, providerConnectionId: box.connectionId, operation: 'oauth.refresh' },
      }),
    ).toBe(1);
  });

  it('mailbox.health-check checks an OAuth mailbox through the mail API (MBX-06)', async () => {
    const box = await oauthMailbox('MICROSOFT', { expiresInMs: 50 * 60_000 });
    await app.get(MailboxJobs).enqueueHealthCheck(ref(), box.id, `it-${randomUUID()}`);
    const row = await until(
      () => prisma.inboxConnection.findFirst({ where: { id: box.id, workspaceId } }),
      (r) => !!(r?.health as { checkedAt?: string } | null)?.checkedAt,
    );
    expect(row).toMatchObject({ status: 'CONNECTED' });
    expect(row?.health).toMatchObject({ lastErrorCode: null });
    expect(
      await prisma.providerCall.count({
        where: { workspaceId, providerConnectionId: box.connectionId, operation: 'mailbox.test' },
      }),
    ).toBe(1);
  });
});
