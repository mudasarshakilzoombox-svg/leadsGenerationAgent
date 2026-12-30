import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { QUEUE_NAMES } from '@lga/contracts';
import {
  buildFakeInbound,
  CampaignScheduler,
  createTenantClient,
  draftContentHash,
  FakeInboundInjector,
  type FakeInboundKind,
  FakeMailboxProvider,
  FILE_STORAGE,
  FileInboxStore,
  type FileStorage,
  InboxSync,
  loadWorkerEnv,
  MAILBOX_PROVIDER,
  MailboxCredentials,
  OutboundSender,
  PrismaService,
  QueueRegistry,
  syncCatalogs,
  type SyncReport,
  type WorkerEnv,
} from '@lga/core';
import { sleep } from '@lga/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';
import { whileQuiet } from './quiesce.js';

const DAY = 86_400_000;
const ALWAYS = { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59' };

/**
 * Inbox sync end to end on real PostgreSQL and Valkey with the fake IMAP mailbox (SND-04,
 * 07 §7, ADR-0063): replies stop the lead (also on a new thread), out-of-office pauses and the
 * tick resumes, auto-replies change nothing, DSNs bounce (hard → suppression, soft → one retry),
 * a mailto unsubscribe suppresses, replays and UIDVALIDITY resyncs store nothing twice, own
 * copies are skipped, an auth failure disconnects, and nothing links across workspaces.
 */
describe('inbox sync worker', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  let env: WorkerEnv;
  let fake: FakeMailboxProvider;
  let sender: OutboundSender;
  let sync: InboxSync;
  let inbox: FileInboxStore;
  const suffix = randomBytes(4).toString('hex');
  const workspaces: string[] = [];
  const users: string[] = [];

  interface Tenant {
    workspaceId: string;
    ownerId: string;
    campaignId: string;
    stepIds: string[];
    mailboxId: string;
    mailboxEmail: string;
    icpId: string;
  }

  async function tenant(key: string): Promise<Tenant> {
    const email = `inbox-${key}-${suffix}@fixture.test`;
    const owner = await prisma.user.create({
      data: { email, emailNormalized: email, name: 'Sam Lee' },
    });
    users.push(owner.id);
    const ws = await prisma.workspace.create({
      data: {
        name: `Inbox ${key}`,
        slug: `inbox-${key}-${suffix}`,
        planKey: 'growth',
        status: 'ACTIVE',
        legalName: 'Brightdesk Ltd',
        physicalAddress: { line1: '1 High Street', city: 'London', country: 'GB' },
        privacyNoticeUrl: 'https://brightdesk.test/privacy',
        members: { create: { userId: owner.id, roleKey: 'OWNER' } },
      },
    });
    workspaces.push(ws.id);
    const profile = await prisma.businessProfile.create({
      data: {
        workspaceId: ws.id,
        name: 'Brightdesk',
        websiteUrl: 'https://brightdesk.test/',
        domain: `brightdesk-${key}-${suffix}.test`,
        status: 'READY',
      },
    });
    const icp = await prisma.icp.create({
      data: {
        workspaceId: ws.id,
        businessProfileId: profile.id,
        name: 'Leaders',
        status: 'ACTIVE',
      },
    });
    const campaign = await prisma.campaign.create({
      data: {
        workspaceId: ws.id,
        businessProfileId: profile.id,
        icpId: icp.id,
        name: `Campaign ${key}`,
        status: 'ACTIVE',
        createdByUserId: owner.id,
        approvedByUserId: owner.id,
        approvedAt: new Date(),
        launchedAt: new Date(),
        timezoneMode: 'FIXED',
        timezone: 'UTC',
        sendWindow: ALWAYS,
      },
    });
    const stepIds: string[] = [];
    for (let i = 0; i < 2; i++) {
      const step = await prisma.campaignStep.create({
        data: {
          workspaceId: ws.id,
          campaignId: campaign.id,
          stepOrder: i + 1,
          intent: i === 0 ? 'INTRO' : 'FOLLOW_UP',
          // Step 2 is days away: the worker's own tick never sends it during the test.
          delayDays: i === 0 ? 0 : 3,
          businessDaysOnly: false,
          threadMode: i === 0 ? 'NEW_THREAD' : 'REPLY_IN_THREAD',
        },
      });
      stepIds.push(step.id);
    }
    const connectionId = randomUUID();
    const address = `sam-${key}-${suffix}@brightdesk.test`;
    await app.get(MailboxCredentials).create(createTenantClient(prisma, ws.id), {
      id: connectionId,
      workspaceId: ws.id,
      ownerUserId: owner.id,
      config: {
        preset: 'gmail',
        smtp: { host: 'smtp.gmail.com', port: 465, security: 'TLS' },
        imap: { host: 'imap.gmail.com', port: 993, security: 'TLS' },
        username: address,
      },
      password: 'fake_ok_password',
    });
    const mailbox = await prisma.inboxConnection.create({
      data: {
        workspaceId: ws.id,
        ownerUserId: owner.id,
        providerConnectionId: connectionId,
        provider: 'SMTP_IMAP',
        status: 'CONNECTED',
        emailAddress: address,
        emailNormalized: address,
        displayName: 'Sam Lee',
        dailyLimit: 100,
        minIntervalSeconds: 1,
        smtpSavesSent: true,
      },
    });
    await prisma.campaignMailbox.create({
      data: { workspaceId: ws.id, campaignId: campaign.id, inboxConnectionId: mailbox.id },
    });
    const t = {
      workspaceId: ws.id,
      ownerId: owner.id,
      campaignId: campaign.id,
      stepIds,
      mailboxId: mailbox.id,
      mailboxEmail: address,
      icpId: icp.id,
    };
    // The first sync starts at the mailbox's current position (no historical import).
    expect((await syncNow(t)).outcome).toBe('synced');
    return t;
  }

  let leadCounter = 0;
  /** A lead whose step 1 has been sent through the real send path. */
  async function sentLead(t: Tenant, email?: string) {
    const n = ++leadCounter;
    const address = email ?? `lee${n}-${suffix}@prospect${n}-${suffix}.test`;
    const contact = await prisma.contact.create({
      data: {
        workspaceId: t.workspaceId,
        firstName: 'Lee',
        fullName: `Lee ${n}`,
        email: address,
        emailNormalized: address,
        emailStatus: 'VALID',
        emailVerifiedAt: new Date(Date.now() - 2 * DAY),
        country: 'GB',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'DISCOVERY',
      },
    });
    const leadRow = await prisma.lead.create({
      data: { workspaceId: t.workspaceId, contactId: contact.id, icpId: t.icpId, tier: 'A' },
    });
    const now = new Date();
    const r = await prisma.campaignRecipient.create({
      data: {
        workspaceId: t.workspaceId,
        campaignId: t.campaignId,
        leadId: leadRow.id,
        contactId: contact.id,
        status: 'ACTIVE',
        inboxConnectionId: t.mailboxId,
        nextActionAt: new Date(now.getTime() + DAY),
        scheduledSendAt: now,
      },
    });
    for (const stepId of t.stepIds) {
      const subject = `Idea for Lee ${n}`;
      const bodyText = `Hi Lee,\n\nA short note.`;
      await prisma.messageDraft.create({
        data: {
          workspaceId: t.workspaceId,
          recipientId: r.id,
          stepId,
          subject,
          bodyText,
          status: 'APPROVED',
          contentHash: draftContentHash(subject, bodyText),
          approvedByUserId: t.ownerId,
          approvedAt: now,
        },
      });
    }
    const outcome = await sender.send({
      workspaceId: t.workspaceId,
      recipientId: r.id,
      stepId: t.stepIds[0]!,
    });
    const after = await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: r.id } });
    expect(outcome, `last block reason: ${after.lastBlockReason}`).toBe('sent');
    const message = await prisma.message.findFirstOrThrow({
      where: { recipientId: r.id, direction: 'OUTBOUND', status: 'SENT' },
    });
    return { recipientId: r.id, contactId: contact.id, email: address, message };
  }

  /** A sync of the mailbox now; waits while the worker's own dispatched sync holds the lock. */
  async function syncNow(t: Pick<Tenant, 'workspaceId' | 'mailboxId'>): Promise<SyncReport> {
    const until = Date.now() + 20_000;
    let report = await sync.syncMailbox(t.workspaceId, t.mailboxId);
    while (report.outcome === 'locked' && Date.now() < until) {
      await sleep(200);
      report = await sync.syncMailbox(t.workspaceId, t.mailboxId);
    }
    return report;
  }

  async function answer(
    t: Tenant,
    l: Awaited<ReturnType<typeof sentLead>>,
    kind: FakeInboundKind,
    opts: { oooDays?: number } = {},
  ) {
    const raw = buildFakeInbound(
      kind,
      {
        rfcMessageId: l.message.rfcMessageId,
        subject: l.message.subject,
        recipientEmail: l.email,
        mailboxEmail: t.mailboxEmail,
      },
      new Date(),
      opts,
    );
    await inbox.deliver(t.mailboxId, raw);
    return syncNow(t);
  }

  const recipient = (id: string) => prisma.campaignRecipient.findUniqueOrThrow({ where: { id } });
  const inboundOf = (t: Tenant) =>
    prisma.message.findMany({
      where: { workspaceId: t.workspaceId, direction: 'INBOUND' },
      orderBy: { createdAt: 'asc' },
    });

  beforeAll(async () => {
    env = loadWorkerEnv({
      ...process.env,
      APP_ENV: 'test',
      LOG_LEVEL: 'warn',
      INTEGRATIONS_MODE: 'fake',
      OUTREACH_SENDING: 'on',
      HEARTBEAT_INTERVAL_MS: '60000',
    });
    app = await Test.createTestingModule({
      imports: [WorkerModule.forRoot(env, { healthServer: false })],
      providers: [FakeInboundInjector],
    }).compile();
    await app.init();
    prisma = app.get(PrismaService);
    fake = app.get<FakeMailboxProvider>(MAILBOX_PROVIDER);
    sender = app.get(OutboundSender);
    sync = app.get(InboxSync);
    inbox = new FileInboxStore(app.get<FileStorage>(FILE_STORAGE));
    await syncCatalogs(prisma);
    for (const q of [QUEUE_NAMES.emailSend, QUEUE_NAMES.inbox, QUEUE_NAMES.notifications])
      await app.get(QueueRegistry).get(q).drain(true);
  });

  afterAll(async () => {
    await whileQuiet(
      app,
      [QUEUE_NAMES.emailSend, QUEUE_NAMES.inbox, QUEUE_NAMES.notifications],
      async () => {
        for (const workspaceId of workspaces) {
          // Messages and events hold NoAction links to recipients; remove them first.
          await prisma.messageEvent.deleteMany({ where: { workspaceId } });
          await prisma.unsubscribe.deleteMany({ where: { workspaceId } });
          await prisma.message.deleteMany({ where: { workspaceId } });
        }
        await prisma.workspace.deleteMany({ where: { id: { in: workspaces } } });
        await prisma.user.deleteMany({ where: { id: { in: users } } });
      },
    );
    await app.close();
  }, 60_000);

  it('a reply stops the lead, threads into its conversation and blocks the next step (AC1)', async () => {
    const t = await tenant('reply');
    const l = await sentLead(t);
    const report = await answer(t, l, 'reply');
    expect(report).toMatchObject({ outcome: 'synced', stored: 1 });

    const r = await recipient(l.recipientId);
    expect(r.status).toBe('REPLIED');
    expect(r.scheduledSendAt).toBeNull();
    const [reply] = await inboundOf(t);
    expect(reply).toMatchObject({
      inboundKind: 'REPLY',
      status: 'RECEIVED',
      contactId: l.contactId,
      recipientId: l.recipientId,
      conversationId: l.message.conversationId,
      inReplyTo: l.message.rfcMessageId,
    });
    expect(reply!.bodyText).toContain('can we talk next week');
    const events = await prisma.messageEvent.findMany({
      where: { recipientId: l.recipientId, type: 'REPLIED' },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      stepId: t.stepIds[0],
      campaignId: expect.any(String) as unknown,
      inboxConnectionId: t.mailboxId,
      occurredAt: reply!.receivedAt,
    });

    // The stored reply is classified by its own job (INB-02).
    await vi.waitFor(
      async () => {
        const c = await prisma.replyClassification.findFirst({ where: { messageId: reply!.id } });
        expect(c?.actions).toEqual(
          expect.arrayContaining([expect.objectContaining({ type: 'SEQUENCE_STOPPED' })]),
        );
      },
      { timeout: 20_000, interval: 200 },
    );

    // SP-04: step 2 is never sent, even when its job runs.
    expect(
      await sender.send({
        workspaceId: t.workspaceId,
        recipientId: l.recipientId,
        stepId: t.stepIds[1]!,
      }),
    ).not.toBe('sent');
  });

  it('replays and a UIDVALIDITY change store nothing twice', async () => {
    const t = await tenant('replay');
    const l = await sentLead(t);
    const before = await prisma.inboxConnection.findUniqueOrThrow({ where: { id: t.mailboxId } });
    await answer(t, l, 'reply');
    expect(await inboundOf(t)).toHaveLength(1);

    // A crash before the cursor was saved: the same batch is read again.
    await prisma.inboxConnection.update({
      where: { id: t.mailboxId },
      data: { syncCursor: before.syncCursor ?? undefined },
    });
    expect(await syncNow(t)).toMatchObject({ outcome: 'synced', stored: 0, duplicates: 1 });

    // The server renumbered the folder: a resync from the last 3 days, deduped.
    fake.setUidValidity(t.mailboxId, '2');
    expect(await syncNow(t)).toMatchObject({ resynced: true, stored: 0, duplicates: 1 });
    expect(await inboundOf(t)).toHaveLength(1);
    expect(
      await prisma.messageEvent.count({ where: { recipientId: l.recipientId, type: 'REPLIED' } }),
    ).toBe(1);
  });

  it('a reply on a new thread still stops the contact’s live lead (owner decision 2026-12-12)', async () => {
    const t = await tenant('newthread');
    const l = await sentLead(t);
    const raw = Buffer.from(
      [
        `Message-ID: <${randomUUID()}@prospect.example>`,
        `From: Lee <${l.email}>`,
        `To: ${t.mailboxEmail}`,
        'Subject: Something else entirely',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Saw your note, let us talk.',
        '',
      ].join('\r\n'),
    );
    await inbox.deliver(t.mailboxId, raw);
    expect(await syncNow(t)).toMatchObject({ stored: 1 });
    expect((await recipient(l.recipientId)).status).toBe('REPLIED');
    const [msg] = await inboundOf(t);
    expect(msg!.contactId).toBe(l.contactId);
    expect(msg!.conversationId).not.toBe(l.message.conversationId);
  });

  it('out-of-office pauses until the return date, and the tick resumes (AC2)', async () => {
    const t = await tenant('ooo');
    const l = await sentLead(t);
    await answer(t, l, 'ooo', { oooDays: 5 });
    const paused = await recipient(l.recipientId);
    expect(paused.status).toBe('PAUSED');
    // "until {today + 5}" → back the day after.
    const expected = new Date();
    expected.setUTCHours(0, 0, 0, 0);
    expect(paused.pausedUntil?.getTime()).toBe(expected.getTime() + 6 * DAY);
    expect(paused.nextActionAt?.getTime()).toBe(paused.pausedUntil?.getTime());
    expect((await inboundOf(t))[0]!.inboundKind).toBe('OUT_OF_OFFICE');
    expect(
      await prisma.auditLog.count({
        where: { workspaceId: t.workspaceId, action: 'campaign_recipient.out_of_office_paused' },
      }),
    ).toBe(1);

    // The return date passes: the next tick resumes the lead.
    await prisma.campaignRecipient.update({
      where: { id: l.recipientId },
      data: { pausedUntil: new Date(Date.now() - 60_000) },
    });
    const scheduler = app.get(CampaignScheduler);
    const until = Date.now() + 20_000;
    let r = await recipient(l.recipientId);
    while (r.status === 'PAUSED' && Date.now() < until) {
      await scheduler.tick();
      r = await recipient(l.recipientId);
      if (r.status === 'PAUSED') await sleep(200);
    }
    expect(r.status).toBe('ACTIVE');
    expect(r.pausedUntil).toBeNull();
  });

  it('an auto-reply is stored and changes nothing', async () => {
    const t = await tenant('auto');
    const l = await sentLead(t);
    await answer(t, l, 'auto');
    expect((await recipient(l.recipientId)).status).toBe('ACTIVE');
    expect((await inboundOf(t))[0]!.inboundKind).toBe('AUTO_REPLY');
    // An auto-reply never counts as "replied" for SP-04 either.
    expect(
      await prisma.messageEvent.count({ where: { recipientId: l.recipientId, type: 'REPLIED' } }),
    ).toBe(0);
  });

  it('a hard DSN bounces and suppresses; a soft DSN frees one retry (07 §7.2)', async () => {
    const t = await tenant('dsn');
    const hard = await sentLead(t);
    await answer(t, hard, 'dsn-hard');
    expect((await recipient(hard.recipientId)).status).toBe('BOUNCED');
    expect(
      (await prisma.message.findUniqueOrThrow({ where: { id: hard.message.id } })).bounceType,
    ).toBe('HARD');
    expect(
      await prisma.suppression.count({
        where: { workspaceId: t.workspaceId, reason: 'HARD_BOUNCE' },
      }),
    ).toBe(1);
    const dsn = (await inboundOf(t))[0]!;
    expect(dsn).toMatchObject({ inboundKind: 'BOUNCE', isBounce: true, contactId: hard.contactId });

    const soft = await sentLead(t);
    await answer(t, soft, 'dsn-soft');
    expect((await recipient(soft.recipientId)).status).toBe('ACTIVE');
    const softMessage = await prisma.message.findUniqueOrThrow({ where: { id: soft.message.id } });
    expect(softMessage).toMatchObject({ bounceType: 'SOFT', status: 'FAILED' });
  });

  it('a mailto unsubscribe suppresses the contact and stops the lead (07 §7)', async () => {
    const t = await tenant('unsub');
    const l = await sentLead(t);
    await answer(t, l, 'unsubscribe');
    expect((await recipient(l.recipientId)).status).toBe('UNSUBSCRIBED');
    const unsub = await prisma.unsubscribe.findFirstOrThrow({
      where: { workspaceId: t.workspaceId, contactId: l.contactId },
    });
    expect(unsub.method).toBe('MAILTO');
    expect(
      await prisma.suppression.count({
        where: { workspaceId: t.workspaceId, reason: 'UNSUBSCRIBED' },
      }),
    ).toBe(1);
  });

  it('skips our own copies and messages from the mailbox itself', async () => {
    const t = await tenant('own');
    const l = await sentLead(t);
    const own = Buffer.from(
      [
        `Message-ID: <${randomUUID()}@brightdesk.test>`,
        `From: ${t.mailboxEmail}`,
        `To: ${l.email}`,
        'Subject: note to self',
        '',
        'hi',
        '',
      ].join('\r\n'),
    );
    await inbox.deliver(t.mailboxId, own);
    expect(await syncNow(t)).toMatchObject({ outcome: 'synced', stored: 0 });
    expect(await inboundOf(t)).toHaveLength(0);
    expect((await recipient(l.recipientId)).status).toBe('ACTIVE');
  });

  it('an auth failure disconnects the mailbox and backs off without moving the cursor', async () => {
    const t = await tenant('auth');
    const before = await prisma.inboxConnection.findUniqueOrThrow({ where: { id: t.mailboxId } });
    fake.setOutcome(t.mailboxId, { ok: false, server: 'imap', code: 'AUTH_FAILED' });
    try {
      expect(await syncNow(t)).toMatchObject({ outcome: 'failed', code: 'AUTH_FAILED' });
    } finally {
      fake.setOutcome(t.mailboxId, null);
    }
    const after = await prisma.inboxConnection.findUniqueOrThrow({ where: { id: t.mailboxId } });
    expect(after.status).toBe('DISCONNECTED');
    expect(after.syncErrorCode).toBe('AUTH_FAILED');
    expect(after.syncFailures).toBe(1);
    expect(after.syncRetryAt!.getTime()).toBeGreaterThan(Date.now());
    expect(after.syncCursor).toEqual(before.syncCursor);
    // A disconnected mailbox is not synced again.
    expect((await syncNow(t)).outcome).toBe('skipped');
  });

  it('never links a message to another workspace’s contact', async () => {
    const a = await tenant('xa');
    const b = await tenant('xb');
    const shared = `shared-${suffix}@prospect-shared.test`;
    const la = await sentLead(a, shared);
    const lb = await sentLead(b, shared);
    await answer(a, la, 'reply');
    expect((await recipient(la.recipientId)).status).toBe('REPLIED');
    expect((await recipient(lb.recipientId)).status).toBe('ACTIVE');
    expect(await inboundOf(b)).toHaveLength(0);
    const [msg] = await inboundOf(a);
    expect(msg!.contactId).toBe(la.contactId);
  });

  it('the dispatcher enqueues due mailboxes once per minute', async () => {
    const t = await tenant('dispatch');
    await prisma.inboxConnection.update({
      where: { id: t.mailboxId },
      data: { lastSyncedAt: new Date(Date.now() - 10 * 60_000) },
    });
    const queue = app.get(QueueRegistry).get(QUEUE_NAMES.inbox);
    const now = new Date();
    await sync.dispatch(now);
    await sync.dispatch(now);
    const jobs = await queue.getJobs(['waiting', 'active', 'completed', 'delayed']);
    const mine = jobs.filter(
      (j) => (j.data as { entity?: { id?: string } }).entity?.id === t.mailboxId,
    );
    expect(mine.length).toBeGreaterThanOrEqual(1);
    expect(new Set(mine.map((j) => j.id)).size).toBe(mine.length);
  });
});
