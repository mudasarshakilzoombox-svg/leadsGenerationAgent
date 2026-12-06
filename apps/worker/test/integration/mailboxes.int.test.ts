// PRD MBX-04 and MBX-06 (P3.1a, ADR-0053) through the real `maintenance` queue: the DNS check job
// stores its results, the health check turns an authentication failure into DISCONNECTED and
// emails the mailbox owner and the workspace Owner, and an expired throttle pause resumes.
import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  CaptureSystemMailer,
  createTenantClient,
  FakeMailboxProvider,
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
});
