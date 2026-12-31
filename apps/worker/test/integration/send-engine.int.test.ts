import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { QUEUE_NAMES } from '@lga/contracts';
import {
  BounceProcessor,
  CampaignAutoPauseResumeReconciler,
  CampaignScheduler,
  createTenantClient,
  DraftGenerationDueReconciler,
  draftContentHash,
  EmailAllowance,
  EmailSendOrphansReconciler,
  EmailSendStuckReconciler,
  FakeMailboxProvider,
  KillSwitchAdmin,
  KillSwitches,
  StandingAdmin,
  UnsubscribeService,
  UnsubscribeTokens,
  UsageAlerts,
  WorkspaceStandingFlagReconciler,
  loadWorkerEnv,
  MAILBOX_PROVIDER,
  MailboxCredentials,
  OutboundSender,
  PrismaService,
  QueueRegistry,
  REDIS,
  SendJobs,
  SuppressionWriter,
  syncCatalogs,
  type WorkerEnv,
} from '@lga/core';
import { sleep } from '@lga/shared';
import type { PinoLogger } from 'nestjs-pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';
import { whileQuiet } from './quiesce.js';

const DAY = 86_400_000;
const ALWAYS = { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59' };
const quiet = { info() {}, warn() {}, error() {}, debug() {} } as unknown as PinoLogger;

/**
 * The send engine end to end on real PostgreSQL and Valkey with the fake mailbox (SND-01 to
 * SND-03, SP-01 to SP-13, ADR-0023, ADR-0060): the tick activates and schedules, the email-send
 * worker sends through SendPolicy, exactly once under concurrency and replays, crash recovery by
 * Message-ID lookup, the block actions, the allowance and trial limits, orphans and the kill switch.
 */
describe('send engine worker', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  let env: WorkerEnv;
  let fake: FakeMailboxProvider;
  let sender: OutboundSender;
  let scheduler: CampaignScheduler;
  const suffix = randomBytes(4).toString('hex');
  const workspaces: string[] = [];
  const users: string[] = [];

  interface Tenant {
    workspaceId: string;
    ownerId: string;
    campaignId: string;
    stepIds: string[];
    mailboxId: string;
    icpId: string;
  }

  async function tenant(
    key: string,
    opts: {
      plan?: string;
      status?: 'ACTIVE' | 'TRIALING';
      steps?: number;
      smtpSavesSent?: boolean | null;
      campaignStatus?: 'ACTIVE' | 'DRAFT';
    } = {},
  ): Promise<Tenant> {
    const email = `send-${key}-${suffix}@fixture.test`;
    const owner = await prisma.user.create({
      data: { email, emailNormalized: email, name: 'Sam Lee' },
    });
    users.push(owner.id);
    const ws = await prisma.workspace.create({
      data: {
        name: `Send ${key}`,
        slug: `send-${key}-${suffix}`,
        planKey: opts.plan ?? 'growth',
        status: opts.status ?? 'ACTIVE',
        trialEndsAt: opts.status === 'TRIALING' ? new Date(Date.now() + 10 * DAY) : null,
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
        status: opts.campaignStatus ?? 'ACTIVE',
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
    for (let i = 0; i < (opts.steps ?? 2); i++) {
      const step = await prisma.campaignStep.create({
        data: {
          workspaceId: ws.id,
          campaignId: campaign.id,
          stepOrder: i + 1,
          intent: i === 0 ? 'INTRO' : 'FOLLOW_UP',
          delayDays: 0,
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
        smtpSavesSent: opts.smtpSavesSent === undefined ? true : opts.smtpSavesSent,
      },
    });
    await prisma.campaignMailbox.create({
      data: { workspaceId: ws.id, campaignId: campaign.id, inboxConnectionId: mailbox.id },
    });
    return {
      workspaceId: ws.id,
      ownerId: owner.id,
      campaignId: campaign.id,
      stepIds,
      mailboxId: mailbox.id,
      icpId: icp.id,
    };
  }

  let leadCounter = 0;
  /** A lead with approved drafts for every step. `scheduled` puts it straight into a slot. */
  async function lead(
    t: Tenant,
    opts: {
      status?: 'PENDING' | 'ACTIVE';
      scheduled?: boolean;
      drafts?: number;
      emailStatus?: 'VALID' | 'INVALID';
      verifiedDaysAgo?: number;
      domain?: string;
    } = {},
  ) {
    const n = ++leadCounter;
    const email = `lee${n}-${suffix}@${opts.domain ?? `prospect${n}-${suffix}.test`}`;
    const contact = await prisma.contact.create({
      data: {
        workspaceId: t.workspaceId,
        firstName: 'Lee',
        fullName: `Lee ${n}`,
        email,
        emailNormalized: email,
        emailStatus: opts.emailStatus ?? 'VALID',
        emailVerifiedAt: new Date(Date.now() - (opts.verifiedDaysAgo ?? 2) * DAY),
        country: 'GB',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'DISCOVERY',
      },
    });
    const leadRow = await prisma.lead.create({
      data: { workspaceId: t.workspaceId, contactId: contact.id, icpId: t.icpId, tier: 'A' },
    });
    const now = new Date();
    const status = opts.status ?? 'ACTIVE';
    const r = await prisma.campaignRecipient.create({
      data: {
        workspaceId: t.workspaceId,
        campaignId: t.campaignId,
        leadId: leadRow.id,
        contactId: contact.id,
        status,
        inboxConnectionId: status === 'ACTIVE' ? t.mailboxId : null,
        // Direct-send cases keep the tick away (due tomorrow) and hold a slot now.
        nextActionAt: opts.scheduled
          ? new Date(now.getTime() + DAY)
          : status === 'ACTIVE'
            ? now
            : null,
        scheduledSendAt: opts.scheduled ? now : null,
      },
    });
    for (let i = 0; i < (opts.drafts ?? t.stepIds.length); i++) {
      const subject = `Idea for Lee ${n}`;
      const bodyText = `Hi Lee,\n\nStep ${i + 1} note.`;
      await prisma.messageDraft.create({
        data: {
          workspaceId: t.workspaceId,
          recipientId: r.id,
          stepId: t.stepIds[i]!,
          subject,
          bodyText,
          status: 'APPROVED',
          contentHash: draftContentHash(subject, bodyText),
          approvedByUserId: t.ownerId,
          approvedAt: now,
        },
      });
    }
    return { recipientId: r.id, contactId: contact.id, email };
  }

  const ref = (t: Tenant, recipientId: string, step = 0) => ({
    workspaceId: t.workspaceId,
    recipientId,
    stepId: t.stepIds[step]!,
  });

  const outbound = (recipientId: string) =>
    prisma.message.findMany({
      where: { recipientId, direction: 'OUTBOUND' },
      orderBy: { createdAt: 'asc' },
    });

  async function waitFor<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 25_000) {
    const until = Date.now() + ms;
    let value = await read();
    while (!done(value) && Date.now() < until) {
      await sleep(250);
      value = await read();
    }
    return value;
  }

  const sendsFor = async (recipientId: string) => {
    const ids = new Set((await outbound(recipientId)).map((m) => m.rfcMessageId));
    return fake.sends.filter((s) => ids.has(s.rfcMessageId)).length;
  };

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
    }).compile();
    await app.init();
    prisma = app.get(PrismaService);
    fake = app.get<FakeMailboxProvider>(MAILBOX_PROVIDER);
    sender = app.get(OutboundSender);
    scheduler = app.get(CampaignScheduler);
    await syncCatalogs(prisma);
    for (const q of [QUEUE_NAMES.emailSend, QUEUE_NAMES.notifications])
      await app.get(QueueRegistry).get(q).drain(true);
  });

  afterAll(async () => {
    await whileQuiet(app, [QUEUE_NAMES.emailSend, QUEUE_NAMES.notifications], async () => {
      for (const workspaceId of workspaces) {
        // Messages and events hold NoAction links to recipients; remove them first.
        await prisma.messageEvent.deleteMany({ where: { workspaceId } });
        await prisma.message.deleteMany({ where: { workspaceId } });
      }
      await prisma.workspace.deleteMany({ where: { id: { in: workspaces } } });
      await prisma.user.deleteMany({ where: { id: { in: users } } });
    });
    await app.close();
  }, 60_000);

  it('launch → tick → email.send → SENT, threaded follow-up, completion (SND-01..03)', async () => {
    const t = await tenant('full');
    const a = await lead(t, { status: 'PENDING' });
    const b = await lead(t, { status: 'PENDING' });

    // The worker's own tick runs too (and may hold the tick lock): wait for the outcome.
    const activated = await waitFor(
      async () => {
        await scheduler.tick();
        return prisma.campaignRecipient.findMany({
          where: { id: { in: [a.recipientId, b.recipientId] } },
        });
      },
      // A tick activates first and picks the mailbox right after: wait for both.
      (rows) => rows.every((r) => r.status !== 'PENDING' && r.inboxConnectionId !== null),
    );
    expect(activated.every((r) => r.inboxConnectionId === t.mailboxId)).toBe(true);

    // Step 1 goes out through the email-send worker.
    for (const l of [a, b]) {
      const sent = await waitFor(
        async () => {
          await scheduler.tick();
          return outbound(l.recipientId);
        },
        (m) => m.some((x) => x.status === 'SENT'),
      );
      // Step 2 has no delay: waiting for one lead may already have sent it for the other.
      expect(sent.filter((m) => m.stepId === t.stepIds[0])).toHaveLength(1);
      expect(sent[0]).toMatchObject({
        status: 'SENT',
        deliveryUnconfirmed: false,
        stepId: t.stepIds[0],
      });
      expect(sent[0]!.rfcMessageId).toMatch(/@brightdesk\.test>$/);
    }
    const afterStep1 = await prisma.campaignRecipient.findUniqueOrThrow({
      where: { id: a.recipientId },
    });
    // Step 2 has no delay, so the ticks above may already have scheduled or sent it.
    expect(afterStep1.currentStepOrder).toBeGreaterThanOrEqual(1);
    expect(afterStep1.conversationId).toBeTruthy();

    // Step 2 replies in the same thread.
    for (const l of [a, b]) {
      const both = await waitFor(
        async () => {
          await scheduler.tick();
          return outbound(l.recipientId);
        },
        (m) => m.filter((x) => x.status === 'SENT').length === 2,
      );
      const [first, second] = both;
      expect(second).toMatchObject({
        status: 'SENT',
        conversationId: first!.conversationId,
        inReplyTo: first!.rfcMessageId,
        references: [first!.rfcMessageId],
      });
      expect(second!.subject).toBe(`Re: ${first!.subject}`);
      expect(await sendsFor(l.recipientId)).toBe(2);
    }

    const done = await prisma.campaignRecipient.findMany({
      where: { id: { in: [a.recipientId, b.recipientId] } },
    });
    expect(done.every((r) => r.status === 'COMPLETED' && r.completedAt)).toBe(true);
    const events = await prisma.messageEvent.findMany({ where: { workspaceId: t.workspaceId } });
    expect(events.map((e) => e.type)).toEqual(['SENT', 'SENT', 'SENT', 'SENT']);
    // Reports count by campaign, step and mailbox (ADR-0068): every event names them.
    for (const e of events)
      expect(e).toMatchObject({
        campaignId: t.campaignId,
        inboxConnectionId: t.mailboxId,
        stepId: expect.any(String) as unknown,
        recipientId: expect.any(String) as unknown,
      });
    const ledger = await prisma.usageLedger.findMany({
      where: { workspaceId: t.workspaceId, metric: 'EMAIL_SENT' },
    });
    expect(ledger.map((l) => l.status)).toEqual(['SETTLED', 'SETTLED', 'SETTLED', 'SETTLED']);
    const drafts = await prisma.messageDraft.findMany({ where: { workspaceId: t.workspaceId } });
    expect(drafts.every((d) => d.status === 'SENT')).toBe(true);

    const campaign = await waitFor(
      async () => {
        await scheduler.tick();
        return prisma.campaign.findUniqueOrThrow({ where: { id: t.campaignId } });
      },
      (c) => c.status === 'COMPLETED',
    );
    expect(campaign.status).toBe('COMPLETED');
  });

  it('sends exactly once under concurrent claims and replays (ADR-0023)', async () => {
    const t = await tenant('dupes', { steps: 1 });
    const l = await lead(t, { scheduled: true });
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () => sender.send(ref(t, l.recipientId))),
    );
    expect(outcomes.filter((o) => o === 'sent')).toHaveLength(1);
    expect(outcomes.every((o) => ['sent', 'duplicate', 'skipped'].includes(o))).toBe(true);
    expect(await sendsFor(l.recipientId)).toBe(1);
    const live = (await outbound(l.recipientId)).filter((m) => m.status !== 'FAILED');
    expect(live).toHaveLength(1);

    // A replayed job after the send: nothing to do, no provider call.
    expect(await sender.send(ref(t, l.recipientId))).toBe('skipped');
    expect(await sendsFor(l.recipientId)).toBe(1);
  });

  it('recovers a crash after the provider accepted: found in Sent → SENT, never resent', async () => {
    const t = await tenant('crash', { steps: 1 });
    const l = await lead(t, { scheduled: true });
    fake.scriptSends(t.mailboxId, { kind: 'accept-then-throw' });
    expect(await sender.send(ref(t, l.recipientId))).toBe('uncertain');
    const [stuck] = await outbound(l.recipientId);
    expect(stuck!.status).toBe('SENDING');
    // Still scheduled: the orphan sweep leaves an in-flight message to the stuck-send sweep.
    expect(await sender.send(ref(t, l.recipientId))).toBe('duplicate');

    expect(await sender.resolveStuck(stuck!)).toBe('SENT');
    const [msg] = await outbound(l.recipientId);
    expect(msg).toMatchObject({ status: 'SENT', deliveryUnconfirmed: false });
    expect(await sendsFor(l.recipientId)).toBe(1);
    const r = await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: l.recipientId } });
    expect(r).toMatchObject({ status: 'COMPLETED', currentStepOrder: 1, scheduledSendAt: null });
  });

  it('not in Sent with reliable Sent copies → FAILED and rescheduled', async () => {
    const t = await tenant('lost-reliable', { steps: 1, smtpSavesSent: true });
    const l = await lead(t, { scheduled: true });
    fake.scriptSends(t.mailboxId, { kind: 'lost' });
    expect(await sender.send(ref(t, l.recipientId))).toBe('uncertain');
    const [stuck] = await outbound(l.recipientId);
    expect(await sender.resolveStuck(stuck!)).toBe('FAILED');
    const r = await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: l.recipientId } });
    expect(r).toMatchObject({ status: 'ACTIVE', scheduledSendAt: null, currentStepOrder: 0 });
    expect(r.nextActionAt).toBeTruthy();
    const ledger = await prisma.usageLedger.findFirstOrThrow({
      where: { workspaceId: t.workspaceId, metric: 'EMAIL_SENT' },
    });
    expect(ledger.status).toBe('RELEASED');

    // Scheduled again, it sends with a new message row and Message-ID.
    await prisma.campaignRecipient.update({
      where: { id: l.recipientId },
      data: { scheduledSendAt: new Date() },
    });
    expect(await sender.send(ref(t, l.recipientId))).toBe('sent');
    const all = await outbound(l.recipientId);
    expect(all.map((m) => m.status)).toEqual(['FAILED', 'SENT']);
    expect(all[0]!.rfcMessageId).not.toBe(all[1]!.rfcMessageId);
  });

  it('not in Sent where copies are unreliable → SENT, delivery unconfirmed, never resent', async () => {
    const t = await tenant('lost-unreliable', { steps: 1, smtpSavesSent: null });
    const l = await lead(t, { scheduled: true });
    fake.scriptSends(t.mailboxId, { kind: 'lost' });
    expect(await sender.send(ref(t, l.recipientId))).toBe('uncertain');
    const [stuck] = await outbound(l.recipientId);
    expect(await sender.resolveStuck(stuck!)).toBe('UNCONFIRMED');
    const [msg] = await outbound(l.recipientId);
    expect(msg).toMatchObject({ status: 'SENT', deliveryUnconfirmed: true });
    expect(await sender.send(ref(t, l.recipientId))).toBe('skipped');
    expect(await sendsFor(l.recipientId)).toBe(1);
  });

  it('the stuck-send reconciler looks up messages older than 10 minutes', async () => {
    const t = await tenant('stuck-sweep', { steps: 1 });
    const l = await lead(t, { scheduled: true });
    fake.scriptSends(t.mailboxId, { kind: 'accept-then-throw' });
    await sender.send(ref(t, l.recipientId));
    await prisma.$executeRaw`UPDATE messages SET updated_at = now() - interval '11 minutes' WHERE recipient_id = ${l.recipientId}::uuid`;
    await app.get(EmailSendStuckReconciler).run();
    const [msg] = await outbound(l.recipientId);
    expect(msg!.status).toBe('SENT');
  });

  it('checks suppression at the last mile: added after scheduling stops the lead (SP-05)', async () => {
    const t = await tenant('suppressed', { steps: 1 });
    const l = await lead(t, { scheduled: true });
    await app.get(SuppressionWriter).addAddress(t.workspaceId, l.email, {
      reason: 'MANUAL',
      sourceType: 'manual',
    });
    expect(await sender.send(ref(t, l.recipientId))).toBe('blocked');
    const r = await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: l.recipientId } });
    expect(r).toMatchObject({
      status: 'STOPPED',
      stopReason: 'suppressed',
      lastBlockReason: 'SP-05:SUPPRESSED',
      scheduledSendAt: null,
    });
    expect(await outbound(l.recipientId)).toHaveLength(0);
  });

  it('holds when the mailbox was disconnected after scheduling (SP-10)', async () => {
    const t = await tenant('disconnected', { steps: 1 });
    const l = await lead(t, { scheduled: true });
    await prisma.inboxConnection.update({
      where: { id: t.mailboxId },
      data: { status: 'DISCONNECTED' },
    });
    expect(await sender.send(ref(t, l.recipientId))).toBe('blocked');
    const r = await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: l.recipientId } });
    expect(r).toMatchObject({
      status: 'ACTIVE',
      lastBlockReason: 'SP-10:MAILBOX_CAPACITY:NOT_CONNECTED',
      scheduledSendAt: null,
    });
    expect(await outbound(l.recipientId)).toHaveLength(0);
  });

  it('stops an address that is no longer sendable and re-verifies a stale one (SP-06)', async () => {
    const t = await tenant('email-status', { steps: 1 });
    const invalid = await lead(t, { scheduled: true, emailStatus: 'INVALID' });
    expect(await sender.send(ref(t, invalid.recipientId))).toBe('blocked');
    expect(
      await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: invalid.recipientId } }),
    ).toMatchObject({ status: 'STOPPED', stopReason: 'email_not_sendable' });

    const stale = await lead(t, { scheduled: true, verifiedDaysAgo: 61 });
    expect(await sender.send(ref(t, stale.recipientId))).toBe('blocked');
    const r = await prisma.campaignRecipient.findUniqueOrThrow({
      where: { id: stale.recipientId },
    });
    expect(r).toMatchObject({
      status: 'ACTIVE',
      lastBlockReason: 'SP-06:EMAIL_NOT_SENDABLE:STALE',
    });
    const contact = await prisma.contact.findUniqueOrThrow({ where: { id: stale.contactId } });
    expect(contact.verificationRequestedAt).not.toBeNull();
  });

  it('maps provider refusals: hard bounce, auth, transient (07 §4.3)', async () => {
    const t = await tenant('refusals', { steps: 1 });
    const smtp = (
      responseCode: number,
      enhancedStatus: string | null,
      stage: 'AUTH' | 'ENVELOPE',
    ) => ({
      kind: 'failure' as const,
      failure: {
        transport: 'SMTP' as const,
        stage,
        responseCode,
        enhancedStatus,
        code: null,
        noReply: false,
      },
    });

    const bounce = await lead(t, { scheduled: true });
    fake.scriptSends(t.mailboxId, smtp(550, '5.1.1', 'ENVELOPE'));
    expect(await sender.send(ref(t, bounce.recipientId))).toBe('failed');
    expect(
      await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: bounce.recipientId } }),
    ).toMatchObject({ status: 'BOUNCED' });
    expect(
      await prisma.suppression.count({
        where: { workspaceId: t.workspaceId, reason: 'HARD_BOUNCE' },
      }),
    ).toBe(1);
    const [bounced] = await outbound(bounce.recipientId);
    expect(bounced).toMatchObject({ status: 'FAILED', bounceType: 'HARD' });
    expect(await prisma.messageEvent.findMany({ where: { messageId: bounced!.id } })).toEqual([
      expect.objectContaining({
        type: 'BOUNCED',
        metadata: expect.objectContaining({ bounceType: 'HARD', synchronous: true }) as unknown,
        ...{
          campaignId: t.campaignId,
          inboxConnectionId: t.mailboxId,
          stepId: expect.any(String) as unknown,
          recipientId: bounce.recipientId,
        },
      }),
    ]);

    const transient = await lead(t, { scheduled: true });
    fake.scriptSends(t.mailboxId, smtp(451, '4.3.0', 'ENVELOPE'));
    expect(await sender.send(ref(t, transient.recipientId))).toBe('failed');
    expect(
      await prisma.messageEvent.findMany({ where: { recipientId: transient.recipientId } }),
    ).toEqual([
      expect.objectContaining({
        type: 'FAILED',
        ...{
          campaignId: t.campaignId,
          inboxConnectionId: t.mailboxId,
          stepId: expect.any(String) as unknown,
          recipientId: transient.recipientId,
        },
      }),
    ]);
    const held = await prisma.campaignRecipient.findUniqueOrThrow({
      where: { id: transient.recipientId },
    });
    expect(held).toMatchObject({ status: 'ACTIVE', scheduledSendAt: null });
    expect(held.lastBlockReason).toMatch(/^SEND_TRANSIENT/);

    const auth = await lead(t, { scheduled: true });
    fake.scriptSends(t.mailboxId, smtp(535, '5.7.8', 'AUTH'));
    expect(await sender.send(ref(t, auth.recipientId))).toBe('failed');
    const box = await prisma.inboxConnection.findUniqueOrThrow({ where: { id: t.mailboxId } });
    expect(box.status).toBe('DISCONNECTED');
    expect(
      await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: auth.recipientId } }),
    ).toMatchObject({ status: 'ACTIVE', scheduledSendAt: null });
    const ledger = await prisma.usageLedger.findMany({
      where: { workspaceId: t.workspaceId, metric: 'EMAIL_SENT' },
    });
    expect(ledger.every((l) => l.status === 'RELEASED')).toBe(true);
  });

  it('pauses on the monthly allowance and resumes when there is room (SP-11, PRD §8.3)', async () => {
    const t = await tenant('allowance', { steps: 1 });
    await prisma.entitlement.create({
      data: { workspaceId: t.workspaceId, key: 'emailsPerMonth', value: 0n, source: 'OVERRIDE' },
    });
    const l = await lead(t, { scheduled: true });
    expect(await sender.send(ref(t, l.recipientId))).toBe('blocked');
    expect(await prisma.campaign.findUniqueOrThrow({ where: { id: t.campaignId } })).toMatchObject({
      status: 'PAUSED',
      pausedReason: 'EMAIL_LIMIT_REACHED',
    });
    expect(
      await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: l.recipientId } }),
    ).toMatchObject({ status: 'ACTIVE', lastBlockReason: 'SP-11:EMAIL_LIMIT_REACHED' });
    // The Owner is told when it happens (owner decision 2026-12-30, ADR-0070).
    expect(
      await prisma.notification.findMany({
        where: { workspaceId: t.workspaceId, type: 'usage.emails_reached' },
      }),
    ).toMatchObject([{ refs: { used: 0, limit: 0 } }]);

    await app.get(CampaignAutoPauseResumeReconciler).run();
    expect((await prisma.campaign.findUniqueOrThrow({ where: { id: t.campaignId } })).status).toBe(
      'PAUSED',
    );
    await prisma.entitlement.deleteMany({ where: { workspaceId: t.workspaceId } });
    await app.get(CampaignAutoPauseResumeReconciler).run();
    expect(await prisma.campaign.findUniqueOrThrow({ where: { id: t.campaignId } })).toMatchObject({
      status: 'ACTIVE',
      pausedReason: null,
    });
  });

  it('enforces the trial limits: 25 a day, 100 in total (SP-12)', async () => {
    const t = await tenant('trial', { plan: 'trial', status: 'TRIALING', steps: 1 });
    const used = (n: number, daysAgo: number) =>
      prisma.usageLedger.createMany({
        data: Array.from({ length: n }, () => ({
          workspaceId: t.workspaceId,
          metric: 'EMAIL_SENT' as const,
          action: 'EMAIL_SENT',
          quantity: 1n,
          status: 'SETTLED' as const,
          period: new Date(Date.now() - daysAgo * DAY).toISOString().slice(0, 7),
          idempotencyKey: `seed_${randomUUID()}`,
          createdAt: new Date(Date.now() - daysAgo * DAY),
        })),
      });
    await used(25, 0);
    const day = await lead(t, { scheduled: true });
    expect(await sender.send(ref(t, day.recipientId))).toBe('blocked');
    const held = await prisma.campaignRecipient.findUniqueOrThrow({
      where: { id: day.recipientId },
    });
    expect(held.lastBlockReason).toBe('SP-12:TRIAL_LIMIT:DAY');
    expect(held.nextActionAt!.getTime()).toBeGreaterThan(Date.now());
    expect((await prisma.campaign.findUniqueOrThrow({ where: { id: t.campaignId } })).status).toBe(
      'ACTIVE',
    );

    await used(75, 3);
    const total = await lead(t, { scheduled: true });
    expect(await sender.send(ref(t, total.recipientId))).toBe('blocked');
    expect(
      await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: total.recipientId } }),
    ).toMatchObject({ lastBlockReason: 'SP-12:TRIAL_LIMIT:TOTAL' });
    expect(await prisma.campaign.findUniqueOrThrow({ where: { id: t.campaignId } })).toMatchObject({
      status: 'PAUSED',
      pausedReason: 'EMAIL_LIMIT_REACHED',
    });
  });

  it('reschedules an orphaned slot whose job was lost', async () => {
    const t = await tenant('orphan', { steps: 1 });
    const l = await lead(t, { scheduled: true });
    await prisma.campaignRecipient.update({
      where: { id: l.recipientId },
      data: { scheduledSendAt: new Date(Date.now() - 20 * 60_000) },
    });
    await app.get(EmailSendOrphansReconciler).run();
    const r = await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: l.recipientId } });
    expect(r.scheduledSendAt).toBeNull();
    expect(r.nextActionAt!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('sends nothing while OUTREACH_SENDING is off (SP-02 global kill switch)', async () => {
    const off = { ...env, OUTREACH_SENDING: 'off' as const };
    const offSwitches = new KillSwitches(prisma, off);
    const offScheduler = new CampaignScheduler(
      prisma,
      app.get(EmailAllowance),
      app.get(UsageAlerts),
      app.get(SendJobs),
      offSwitches,
      app.get(REDIS),
      off,
      quiet,
    );
    expect(await offScheduler.tick()).toMatchObject({ skipped: 'SENDING_OFF' });

    const t = await tenant('killswitch', { steps: 1 });
    const l = await lead(t, { scheduled: true });
    // The same collaborators as the running app; only the env differs.
    const deps = sender as unknown as Record<
      | 'source'
      | 'replies'
      | 'mailboxes'
      | 'mime'
      | 'allowance'
      | 'suppression'
      | 'mailboxStatus'
      | 'unsubscribe'
      | 'bounces',
      never
    >;
    const offSender = new OutboundSender(
      prisma,
      deps.source,
      deps.replies,
      deps.mailboxes,
      deps.mime,
      deps.allowance,
      deps.suppression,
      deps.mailboxStatus,
      deps.unsubscribe,
      offSwitches,
      deps.bounces,
      off,
      quiet,
    );
    expect(await offSender.send(ref(t, l.recipientId))).toBe('blocked');
    expect(
      await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: l.recipientId } }),
    ).toMatchObject({ lastBlockReason: 'SP-02:KILL_SWITCH:GLOBAL', status: 'ACTIVE' });
    expect(await outbound(l.recipientId)).toHaveLength(0);
  });

  // ---- P3.5: compliance part 2 (SND-05, SND-06, SND-07, SA-02, SA-03; ADR-0062)

  const smtpReject = (responseCode: number, enhancedStatus: string) => ({
    kind: 'failure' as const,
    failure: {
      transport: 'SMTP' as const,
      stage: 'ENVELOPE' as const,
      responseCode,
      enhancedStatus,
      code: null,
      noReply: false,
    },
  });

  it('an unsubscribe after scheduling stops the queued send (SND-05)', async () => {
    const t = await tenant('unsub', { steps: 1 });
    const l = await lead(t, { scheduled: true });
    const token = app
      .get(UnsubscribeTokens)
      .issue({ workspaceId: t.workspaceId, contactId: l.contactId, campaignId: t.campaignId });
    await app.get(UnsubscribeService).apply(token, 'ONE_CLICK', {});
    // The slot was released with the enrollment; the queued job finds nothing to send.
    expect(await sender.send(ref(t, l.recipientId))).not.toBe('sent');
    expect(await outbound(l.recipientId)).toHaveLength(0);
    expect(
      await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: l.recipientId } }),
    ).toMatchObject({ status: 'UNSUBSCRIBED', scheduledSendAt: null });
  });

  it('hard bounces past the threshold pause the campaign and never auto-resume (SND-06)', async () => {
    const t = await tenant('bounces', { steps: 1 });
    const leads: Array<Awaited<ReturnType<typeof lead>>> = [];
    for (let i = 0; i < 4; i++) leads.push(await lead(t, { scheduled: true }));
    for (const [i, l] of leads.entries()) {
      fake.scriptSends(t.mailboxId, smtpReject(550, '5.1.1'));
      expect(await sender.send(ref(t, l.recipientId))).toBe('failed');
      const campaign = await prisma.campaign.findUniqueOrThrow({ where: { id: t.campaignId } });
      // Four hard bounces pause at any volume; three do not.
      expect(campaign.status).toBe(i < 3 ? 'ACTIVE' : 'PAUSED');
    }
    expect(await prisma.campaign.findUniqueOrThrow({ where: { id: t.campaignId } })).toMatchObject({
      status: 'PAUSED',
      pausedReason: 'BOUNCE_THRESHOLD',
    });
    const contact = await prisma.contact.findUniqueOrThrow({ where: { id: leads[0]!.contactId } });
    expect(contact.emailStatus).toBe('INVALID');
    expect(
      await prisma.suppression.count({
        where: { workspaceId: t.workspaceId, reason: 'HARD_BOUNCE' },
      }),
    ).toBe(4);
    // Audited (the running worker delivers the campaign.auto_paused email itself).
    expect(
      await prisma.auditLog.findFirst({
        where: {
          workspaceId: t.workspaceId,
          action: 'campaign.auto_paused',
          targetId: t.campaignId,
        },
      }),
    ).toMatchObject({ actorType: 'SYSTEM' });
    await app.get(CampaignAutoPauseResumeReconciler).run();
    expect((await prisma.campaign.findUniqueOrThrow({ where: { id: t.campaignId } })).status).toBe(
      'PAUSED',
    );
  });

  it('the DSN hook: hard suppresses, a first soft bounce resends once, a second stops (SND-06)', async () => {
    // Two steps, so the lead is still mid-sequence when the report arrives.
    const t = await tenant('dsn', { steps: 2 });
    const bounces = app.get(BounceProcessor);
    const sent = async () => {
      const l = await lead(t, { scheduled: true });
      expect(await sender.send(ref(t, l.recipientId))).toBe('sent');
      const [m] = await outbound(l.recipientId);
      return { ...l, rfcMessageId: m!.rfcMessageId };
    };
    const dsn = (l: { email: string; rfcMessageId: string }, status: string, n: string) =>
      bounces.recordDsn(
        {
          workspaceId: t.workspaceId,
          rfcMessageId: l.rfcMessageId,
          recipient: l.email,
          status,
          action: 'failed',
          dsnMessageId: `<dsn-${n}-${suffix}@mailer.test>`,
        },
        new Date(),
      );

    const hard = await sent();
    expect(await dsn(hard, '5.1.1', 'h1')).toBe('HARD');
    expect(await dsn(hard, '5.1.1', 'h1')).toBe('HARD');
    expect(
      await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: hard.recipientId } }),
    ).toMatchObject({ status: 'BOUNCED' });
    expect(
      await prisma.messageEvent.count({
        where: { workspaceId: t.workspaceId, recipientId: hard.recipientId, type: 'BOUNCED' },
      }),
    ).toBe(1);

    const soft = await sent();
    expect(await dsn(soft, '4.2.2', 's1')).toBe('SOFT_RETRY');
    expect(
      await prisma.messageEvent.findMany({
        where: { recipientId: soft.recipientId, type: 'BOUNCED' },
      }),
    ).toEqual([
      expect.objectContaining({
        metadata: expect.objectContaining({ bounceType: 'SOFT' }) as unknown,
        ...{
          campaignId: t.campaignId,
          inboxConnectionId: t.mailboxId,
          stepId: expect.any(String) as unknown,
          recipientId: soft.recipientId,
        },
      }),
    ]);
    const retry = await prisma.campaignRecipient.findUniqueOrThrow({
      where: { id: soft.recipientId },
    });
    expect(retry).toMatchObject({ status: 'ACTIVE', currentStepOrder: 0 });
    expect(retry.nextActionAt!.getTime()).toBeGreaterThan(Date.now() + 23 * 60 * 60_000);
    // The resend goes out (exactly-once key freed by the FAILED first message).
    await prisma.campaignRecipient.update({
      where: { id: soft.recipientId },
      data: { scheduledSendAt: new Date() },
    });
    expect(await sender.send(ref(t, soft.recipientId))).toBe('sent');
    const second = (await outbound(soft.recipientId)).at(-1)!;
    expect(await dsn({ email: soft.email, rfcMessageId: second.rfcMessageId }, '4.2.2', 's2')).toBe(
      'SOFT_FAILED',
    );
    expect(
      await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: soft.recipientId } }),
    ).toMatchObject({ status: 'STOPPED', stopReason: 'soft_bounce_failed' });
    expect(
      await prisma.suppression.count({
        where: { workspaceId: t.workspaceId, emailNormalized: soft.email },
      }),
    ).toBe(0);

    expect(
      await bounces.recordDsn(
        {
          workspaceId: t.workspaceId,
          rfcMessageId: '<unknown@x.test>',
          recipient: 'x@x.test',
          status: '5.1.1',
          action: 'failed',
          dsnMessageId: `<dsn-u-${suffix}@mailer.test>`,
        },
        new Date(),
      ),
    ).toBe('NOT_FOUND');
  });

  it('kill switches stop sends at the claim and release when cleared (SA-03)', async () => {
    const t = await tenant('switches', { steps: 1 });
    const admin = app.get(KillSwitchAdmin);
    for (const scope of ['SENDING_GLOBAL', 'SENDING_WORKSPACE', 'SENDING_MAILBOX'] as const) {
      const l = await lead(t, { scheduled: true });
      const { killSwitch } = await admin.set(
        {
          scope,
          workspaceId: scope === 'SENDING_GLOBAL' ? null : t.workspaceId,
          target: scope === 'SENDING_MAILBOX' ? t.mailboxId : null,
          reason: 'integration test',
        },
        null,
        {},
      );
      try {
        expect(await sender.send(ref(t, l.recipientId))).toBe('blocked');
        expect(
          (await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: l.recipientId } }))
            .lastBlockReason,
        ).toBe(`SP-02:KILL_SWITCH:${scope.replace('SENDING_', '')}`);
      } finally {
        await admin.clear(killSwitch.id, null, {});
      }
      await prisma.campaignRecipient.update({
        where: { id: l.recipientId },
        data: { scheduledSendAt: new Date() },
      });
      expect(await sender.send(ref(t, l.recipientId))).toBe('sent');
    }
    expect(
      await prisma.auditLog.count({
        where: {
          action: { in: ['killswitch.set', 'killswitch.cleared'] },
          workspaceId: t.workspaceId,
        },
      }),
    ).toBe(4);
  });

  it('AI and provider switches, and a suspension, block AI tasks and provider calls (SA-03)', async () => {
    const t = await tenant('ai-switch', { steps: 1 });
    const admin = app.get(KillSwitchAdmin);
    const reader = app.get(KillSwitches);
    const task = await admin.set(
      { scope: 'AI_TASK', target: 'draft.generate', reason: 'bad outputs' },
      null,
      {},
    );
    const provider = await admin.set(
      { scope: 'PROVIDER', target: 'hunter', reason: 'provider incident' },
      null,
      {},
    );
    try {
      reader.invalidate();
      expect(await reader.aiBlocked(t.workspaceId, 'draft.generate')).toMatch(/task switch/);
      expect(await reader.aiBlocked(t.workspaceId, 'reply.classify')).toBeNull();
      expect(await reader.providerDisabled('hunter')).toBe(true);
      expect(await reader.providerDisabled('millionverifier')).toBe(false);
    } finally {
      await admin.clear(task.killSwitch.id, null, {});
      await admin.clear(provider.killSwitch.id, null, {});
    }
    await prisma.workspace.update({
      where: { id: t.workspaceId },
      data: { sendingStanding: 'SUSPENDED' },
    });
    reader.invalidate();
    expect(await reader.aiBlocked(t.workspaceId, 'draft.generate')).toBe('workspace suspended');
    // Reply classification is free and essential: never blocked by a suspension.
    expect(await reader.aiBlocked(t.workspaceId, 'reply.classify')).toBeNull();
  });

  it('a suspension pauses campaigns, refuses credits and resumes when lifted (SA-02)', async () => {
    const t = await tenant('suspend', { steps: 1 });
    const l = await lead(t, { scheduled: true });
    const standing = app.get(StandingAdmin);
    const result = await standing.set(
      { workspaceId: t.workspaceId, standing: 'SUSPENDED', reason: 'abuse', actorUserId: null },
      {},
    );
    expect(result).toMatchObject({ changed: true, campaignsPaused: 1 });
    expect(await prisma.campaign.findUniqueOrThrow({ where: { id: t.campaignId } })).toMatchObject({
      status: 'PAUSED',
      pausedReason: 'WORKSPACE_SUSPENDED',
    });
    expect(await sender.send(ref(t, l.recipientId))).not.toBe('sent');
    expect(await outbound(l.recipientId)).toHaveLength(0);
    await app.get(CampaignAutoPauseResumeReconciler).run();
    expect((await prisma.campaign.findUniqueOrThrow({ where: { id: t.campaignId } })).status).toBe(
      'PAUSED',
    );
    await standing.set(
      { workspaceId: t.workspaceId, standing: 'GOOD', reason: 'reviewed', actorUserId: null },
      {},
    );
    await app.get(CampaignAutoPauseResumeReconciler).run();
    expect(await prisma.campaign.findUniqueOrThrow({ where: { id: t.campaignId } })).toMatchObject({
      status: 'ACTIVE',
      pausedReason: null,
    });
  });

  it('an unpaid plan pauses campaigns after its grace period and resumes them once paid (BIL-05)', async () => {
    const t = await tenant('unpaid', { steps: 1 });
    const l = await lead(t, { scheduled: true });
    const manual = await tenant('unpaid-manual', { steps: 1 });
    await prisma.campaign.update({
      where: { id: manual.campaignId },
      data: { status: 'PAUSED', pausedReason: 'MANUAL' },
    });
    const pay = async (status: 'PAST_DUE' | 'ACTIVE' | 'READ_ONLY', graceMs: number | null) => {
      for (const { workspaceId } of [t, manual]) {
        const gracePeriodEndsAt = graceMs === null ? null : new Date(Date.now() + graceMs);
        const sub = {
          status: status === 'ACTIVE' ? status : 'PAST_DUE',
          gracePeriodEndsAt,
        } as const;
        await prisma.workspace.update({ where: { id: workspaceId }, data: { status } });
        await prisma.subscription.upsert({
          where: { workspaceId },
          create: { workspaceId, planKey: 'growth', provider: 'STRIPE', ...sub },
          update: sub,
        });
      }
      await app.get(CampaignAutoPauseResumeReconciler).run();
      return prisma.campaign.findUniqueOrThrow({ where: { id: t.campaignId } });
    };
    // Within the 7 days everything keeps working.
    expect(await pay('PAST_DUE', 60_000)).toMatchObject({ status: 'ACTIVE' });
    // After them it stops, also for an email that was already queued.
    expect(await pay('PAST_DUE', -1)).toMatchObject({ status: 'PAUSED', pausedReason: 'PAST_DUE' });
    expect(await sender.send(ref(t, l.recipientId))).not.toBe('sent');
    expect(await outbound(l.recipientId)).toHaveLength(0);
    expect(await pay('READ_ONLY', null)).toMatchObject({ status: 'PAUSED' });
    // Paid: ours resume, the one a person paused does not (owner decision 2026-12-30).
    expect(await pay('ACTIVE', null)).toMatchObject({ status: 'ACTIVE', pausedReason: null });
    expect(
      await prisma.campaign.findUniqueOrThrow({ where: { id: manual.campaignId } }),
    ).toMatchObject({ status: 'PAUSED', pausedReason: 'MANUAL' });
  });

  it('RESTRICTED halves the mailbox cap in the scheduler (SA-02)', async () => {
    const t = await tenant('restricted', { steps: 1 });
    await prisma.inboxConnection.update({ where: { id: t.mailboxId }, data: { dailyLimit: 4 } });
    await prisma.workspace.update({
      where: { id: t.workspaceId },
      data: { sendingStanding: 'RESTRICTED', standingReason: 'test' },
    });
    const leads: Array<Awaited<ReturnType<typeof lead>>> = [];
    for (let i = 0; i < 4; i++) leads.push(await lead(t));
    const rows = await waitFor(
      async () => {
        await scheduler.tick();
        return prisma.campaignRecipient.findMany({
          where: { id: { in: leads.map((x) => x.recipientId) } },
        });
      },
      (r) => r.filter((x) => x.scheduledSendAt !== null || x.lastSentAt !== null).length >= 2,
      10_000,
    );
    // Give the tick a little longer, then check nothing beyond half the cap was scheduled today.
    await scheduler.tick();
    const scheduledOrSent = (
      await prisma.campaignRecipient.findMany({
        where: { id: { in: rows.map((x) => x.id) } },
      })
    ).filter((x) => x.scheduledSendAt !== null || x.lastSentAt !== null);
    expect(scheduledOrSent).toHaveLength(2);
  });

  it('flags a GOOD workspace with too many hard bounces as WARNING (SA-02 auto-flag)', async () => {
    const t = await tenant('flag', { steps: 1 });
    const l = await lead(t);
    const step = t.stepIds[0]!;
    const conversation = await prisma.conversation.create({
      data: {
        workspaceId: t.workspaceId,
        inboxConnectionId: t.mailboxId,
        contactId: l.contactId,
        subject: 'Flag',
        lastMessageAt: new Date(),
      },
    });
    const rows = Array.from({ length: 60 }, (_, i) => ({
      workspaceId: t.workspaceId,
      conversationId: conversation.id,
      inboxConnectionId: t.mailboxId,
      contactId: l.contactId,
      direction: 'OUTBOUND' as const,
      status: i < 4 ? ('FAILED' as const) : ('SENT' as const),
      bounceType: i < 4 ? ('HARD' as const) : null,
      sentAt: i < 4 ? null : new Date(),
      subject: 'x',
      fromEmail: 'sam@brightdesk.test',
      toEmails: [`p${i}@prospect.test`],
      rfcMessageId: `<flag-${i}-${suffix}@brightdesk.test>`,
    }));
    // 4 of 60 = 6.7% > 5%.
    await prisma.message.createMany({ data: rows });
    void step;
    const report = await app.get(WorkspaceStandingFlagReconciler).flag(new Date());
    expect(report.acted).toBeGreaterThanOrEqual(1);
    expect(
      await prisma.workspace.findUniqueOrThrow({ where: { id: t.workspaceId } }),
    ).toMatchObject({ sendingStanding: 'WARNING' });
    // Never changes it again, and never restores it.
    await app.get(WorkspaceStandingFlagReconciler).flag(new Date());
    expect(
      await prisma.auditLog.count({
        where: { workspaceId: t.workspaceId, action: 'workspace.standing_changed' },
      }),
    ).toBe(1);
  });

  it('never writes step-1 drafts automatically (owner decision 2026-12-09)', async () => {
    const t = await tenant('no-step1', { steps: 2 });
    const l = await lead(t, { drafts: 0 });
    await app.get(DraftGenerationDueReconciler).run();
    expect(await prisma.messageDraft.count({ where: { recipientId: l.recipientId } })).toBe(0);
    // The tick holds it for the review queue instead of sending.
    const r = await waitFor(
      async () => {
        await scheduler.tick();
        return prisma.campaignRecipient.findUniqueOrThrow({ where: { id: l.recipientId } });
      },
      (row) => row.lastBlockReason !== null,
    );
    expect(r).toMatchObject({ scheduledSendAt: null, lastBlockReason: 'NO_APPROVED_DRAFT' });
  });
});
