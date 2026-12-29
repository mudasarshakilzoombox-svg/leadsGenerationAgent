import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { QUEUE_NAMES, type ReplyCategory } from '@lga/contracts';
import {
  BounceProcessor,
  createTenantClient,
  type FakeMailboxProvider,
  type FakeProvider,
  KillSwitchAdmin,
  loadWorkerEnv,
  MAILBOX_PROVIDER,
  MailboxCredentials,
  OutboundSender,
  PrismaService,
  ReplyJobs,
  ReplySendPendingReconciler,
  ReplySuggester,
  ReplySuggestionStuckReconciler,
  RetryableSuggestError,
  syncCatalogs,
} from '@lga/core';
import { sleep } from '@lga/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';
import { whileQuiet } from './quiesce.js';

const DAY = 86_400_000;
const BOOKING = 'https://cal.example/sam/intro';

/**
 * Replies written in the inbox and suggested ones, on real PostgreSQL and Valkey with the fake
 * mailbox and the fake model (INB-04, INB-05, ADR-0066): one email per reply from the thread's own
 * mailbox, the policy blocks, crashes and bounces, campaign numbers left alone, and a credit only
 * for a usable suggestion.
 */
describe('inbox replies worker', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  let mail: FakeMailboxProvider;
  let ai: FakeProvider;
  let sender: OutboundSender;
  let suggester: ReplySuggester;
  const raws: { mailboxId: string | null; from: string; to: string; raw: string }[] = [];
  const suffix = randomBytes(4).toString('hex');
  const workspaces: string[] = [];
  const users: string[] = [];
  let counter = 0;

  async function tenant(opts: { credits?: number } = {}) {
    const n = ++counter;
    const email = `rep-${n}-${suffix}@fixture.test`;
    const owner = await prisma.user.create({
      data: { email, emailNormalized: email, name: 'Sam Lee' },
    });
    users.push(owner.id);
    const { id: workspaceId } = await prisma.workspace.create({
      data: {
        name: `Replies ${n}`,
        slug: `rep-${n}-${suffix}`,
        planKey: 'growth',
        status: 'ACTIVE',
        members: { create: { userId: owner.id, roleKey: 'OWNER', bookingUrl: BOOKING } },
      },
    });
    workspaces.push(workspaceId);
    if (opts.credits)
      await prisma.creditGrant.create({
        data: {
          workspaceId,
          source: 'PLAN',
          grantedMillicredits: BigInt(opts.credits * 1000),
          remainingMillicredits: BigInt(opts.credits * 1000),
          expiresAt: new Date(Date.now() + 30 * DAY),
        },
      });
    const profile = await prisma.businessProfile.create({
      data: {
        workspaceId,
        name: 'Brightdesk',
        websiteUrl: 'https://brightdesk.test/',
        domain: `rep-${n}-${suffix}.test`,
        status: 'READY',
      },
    });
    const icp = await prisma.icp.create({
      data: { workspaceId, businessProfileId: profile.id, name: 'Leaders', status: 'ACTIVE' },
    });
    const campaign = await prisma.campaign.create({
      data: {
        workspaceId,
        businessProfileId: profile.id,
        icpId: icp.id,
        name: 'First',
        status: 'ACTIVE',
        createdByUserId: owner.id,
        timezoneMode: 'FIXED',
        timezone: 'UTC',
        sendWindow: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59' },
      },
    });
    const connectionId = randomUUID();
    const address = `sam-${n}-${suffix}@brightdesk.test`;
    await app.get(MailboxCredentials).create(createTenantClient(prisma, workspaceId), {
      id: connectionId,
      workspaceId,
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
        workspaceId,
        ownerUserId: owner.id,
        providerConnectionId: connectionId,
        provider: 'SMTP_IMAP',
        status: 'CONNECTED',
        emailAddress: address,
        emailNormalized: address,
        displayName: 'Sam Lee',
        signatureText: 'Sam\nBrightdesk',
        // Used up: a person's own answer is not held back by the campaign cap.
        dailyLimit: 1,
        smtpSavesSent: true,
      },
    });
    return {
      workspaceId,
      ownerId: owner.id,
      icpId: icp.id,
      campaignId: campaign.id,
      mailboxId: mailbox.id,
      address,
    };
  }
  type Tenant = Awaited<ReturnType<typeof tenant>>;

  /** A lead who answered our first email. */
  async function thread(
    t: Tenant,
    over: { category?: ReplyCategory; body?: string; from?: string } = {},
  ) {
    const n = ++counter;
    const email = `lee${n}-${suffix}@prospect${n}-${suffix}.test`;
    const contact = await prisma.contact.create({
      data: {
        workspaceId: t.workspaceId,
        firstName: 'Lee',
        fullName: `Lee ${n}`,
        email,
        emailNormalized: email,
        emailStatus: 'VALID',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'DISCOVERY',
      },
    });
    const lead = await prisma.lead.create({
      data: { workspaceId: t.workspaceId, contactId: contact.id, icpId: t.icpId, tier: 'A' },
    });
    const recipient = await prisma.campaignRecipient.create({
      data: {
        workspaceId: t.workspaceId,
        campaignId: t.campaignId,
        leadId: lead.id,
        contactId: contact.id,
        status: 'REPLIED',
        completedAt: new Date(),
        inboxConnectionId: t.mailboxId,
      },
    });
    const conversation = await prisma.conversation.create({
      data: {
        workspaceId: t.workspaceId,
        inboxConnectionId: t.mailboxId,
        contactId: contact.id,
        subject: 'Idea',
        isUnread: true,
      },
    });
    const base = {
      workspaceId: t.workspaceId,
      conversationId: conversation.id,
      inboxConnectionId: t.mailboxId,
      recipientId: recipient.id,
      contactId: contact.id,
    };
    const ours = await prisma.message.create({
      data: {
        ...base,
        direction: 'OUTBOUND',
        status: 'SENT',
        rfcMessageId: `<${randomUUID()}@brightdesk.test>`,
        toEmails: [email],
        subject: 'Idea',
        bodyText: 'Hi Lee,\n\nA short note about your support desk.',
        sentAt: new Date(Date.now() - DAY),
        createdAt: new Date(Date.now() - DAY),
      },
    });
    const theirs = await prisma.message.create({
      data: {
        ...base,
        direction: 'INBOUND',
        status: 'RECEIVED',
        inboundKind: 'REPLY',
        rfcMessageId: `<${randomUUID()}@prospect.test>`,
        inReplyTo: ours.rfcMessageId,
        references: [ours.rfcMessageId],
        fromEmail: over.from ?? email,
        toEmails: [t.address],
        subject: 'Re: Idea',
        bodyText: over.body ?? 'Sounds good, can we talk?',
        receivedAt: new Date(),
      },
    });
    await prisma.replyClassification.create({
      data: {
        workspaceId: t.workspaceId,
        messageId: theirs.id,
        category: over.category ?? 'INTERESTED',
        confidence: '0.900',
      },
    });
    const task = await prisma.task.create({
      data: {
        workspaceId: t.workspaceId,
        type: 'RESPOND_TO_REPLY',
        conversationId: conversation.id,
        messageId: theirs.id,
      },
    });
    return {
      email,
      contactId: contact.id,
      recipientId: recipient.id,
      conversationId: conversation.id,
      ours,
      theirs,
      taskId: task.id,
    };
  }
  type Thread = Awaited<ReturnType<typeof thread>>;

  const write = (t: Tenant, c: Thread, over: { createdAt?: Date; updatedAt?: Date } = {}) =>
    prisma.conversationReply.create({
      data: {
        workspaceId: t.workspaceId,
        conversationId: c.conversationId,
        answeredMessageId: c.theirs.id,
        authorUserId: t.ownerId,
        bodyText: 'Hi Lee,\n\nHappy to talk on Tuesday.',
        idempotencyKey: randomUUID(),
        ...over,
      },
    });
  const ref = (t: Tenant, replyId: string) => ({ workspaceId: t.workspaceId, replyId });
  const replyRow = (id: string) => prisma.conversationReply.findUniqueOrThrow({ where: { id } });
  const conversationRow = (c: Thread) =>
    prisma.conversation.findUniqueOrThrow({ where: { id: c.conversationId } });
  const taskRow = (c: Thread) => prisma.task.findUniqueOrThrow({ where: { id: c.taskId } });
  const sentFor = (replyId: string) =>
    prisma.message.findMany({ where: { replyId }, orderBy: { createdAt: 'asc' } });

  const suggestion = (
    t: Tenant,
    c: Thread,
    over: { version?: number; createdAt?: Date; updatedAt?: Date } = {},
  ) =>
    prisma.replySuggestion.create({
      data: {
        workspaceId: t.workspaceId,
        messageId: c.theirs.id,
        version: 1,
        requestedByUserId: t.ownerId,
        ...over,
      },
    });
  const suggestionRow = (id: string) => prisma.replySuggestion.findUniqueOrThrow({ where: { id } });
  const charged = async (t: Tenant) =>
    (await prisma.usageLedger.findMany({ where: { workspaceId: t.workspaceId } })).map(
      (l) => l.status,
    );

  async function waitFor<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 25_000) {
    const until = Date.now() + ms;
    let value = await read();
    while (!done(value) && Date.now() < until) {
      await sleep(200);
      value = await read();
    }
    return value;
  }

  beforeAll(async () => {
    const env = loadWorkerEnv({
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
    mail = app.get<FakeMailboxProvider>(MAILBOX_PROVIDER);
    ai = app.get<{ fake: FakeProvider }>(Symbol.for('lga.LlmProviders')).fake;
    sender = app.get(OutboundSender);
    suggester = app.get(ReplySuggester);
    const sendRaw = mail.sendRaw.bind(mail);
    vi.spyOn(mail, 'sendRaw').mockImplementation((ctx, m) => {
      raws.push({ mailboxId: ctx.mailboxId, ...m.envelope, raw: m.raw.toString('utf8') });
      return sendRaw(ctx, m);
    });
    await syncCatalogs(prisma);
  });

  afterAll(async () => {
    await whileQuiet(
      app,
      [QUEUE_NAMES.emailSend, QUEUE_NAMES.ai, QUEUE_NAMES.inbox, QUEUE_NAMES.notifications],
      async () => {
        for (const workspaceId of workspaces) {
          await prisma.messageEvent.deleteMany({ where: { workspaceId } });
          await prisma.message.deleteMany({ where: { workspaceId } });
        }
        await prisma.workspace.deleteMany({ where: { id: { in: workspaces } } });
        await prisma.user.deleteMany({ where: { id: { in: users } } });
      },
    );
    await app.close();
  }, 60_000);

  describe('sending (INB-04)', () => {
    it('sends once from the mailbox of the thread, threaded, without a campaign footer', async () => {
      const t = await tenant();
      const c = await thread(t);
      const row = await write(t, c);
      const before = raws.length;
      expect(await sender.sendReply(ref(t, row.id))).toBe('sent');
      // A replayed job finds nothing to send.
      expect(await sender.sendReply(ref(t, row.id))).toBe('skipped');

      expect(raws).toHaveLength(before + 1);
      const out = raws.at(-1)!;
      expect(out).toMatchObject({ mailboxId: t.mailboxId, from: t.address, to: c.email });
      const head = out.raw.split('\r\n\r\n')[0]!.replace(/\r\n[ \t]+/g, ' ');
      expect(head).toContain('Subject: Re: Idea');
      expect(head).toContain(`In-Reply-To: ${c.theirs.rfcMessageId}`);
      expect(head).toContain(`References: ${c.ours.rfcMessageId} ${c.theirs.rfcMessageId}`);
      expect(head).not.toMatch(/List-Unsubscribe/i);
      expect(out.raw).toContain('Happy to talk on Tuesday.');
      expect(out.raw).toContain('Brightdesk');
      expect(out.raw).not.toMatch(/unsubscribe/i);

      expect(await replyRow(row.id)).toMatchObject({ status: 'SENT', reasonCode: null });
      expect(await sentFor(row.id)).toMatchObject([
        { status: 'SENT', conversationId: c.conversationId, toEmails: [c.email] },
      ]);
      expect(await conversationRow(c)).toMatchObject({ status: 'AWAITING_REPLY' });
      expect(await taskRow(c)).toMatchObject({ status: 'DONE', completedByUserId: t.ownerId });
    });

    it('leaves campaign numbers and the email allowance alone', async () => {
      const t = await tenant();
      const c = await thread(t);
      const recipient = () =>
        prisma.campaignRecipient.findUniqueOrThrow({ where: { id: c.recipientId } });
      const before = await recipient();
      const row = await write(t, c);
      expect(await sender.sendReply(ref(t, row.id))).toBe('sent');
      expect(await recipient()).toEqual(before);
      expect(await prisma.messageEvent.count({ where: { workspaceId: t.workspaceId } })).toBe(0);
      expect(await charged(t)).toEqual([]);
    });

    it('answers the person who wrote, also when that is a colleague', async () => {
      const t = await tenant();
      const c = await thread(t, { from: `priya-${suffix}@colleague.test` });
      const row = await write(t, c);
      expect(await sender.sendReply(ref(t, row.id))).toBe('sent');
      expect(raws.at(-1)!.to).toBe(`priya-${suffix}@colleague.test`);
    });

    it('sends one email under concurrency, and through the queue', async () => {
      const t = await tenant();
      const c = await thread(t);
      const row = await write(t, c);
      const before = raws.length;
      const outcomes = await Promise.all([1, 2, 3, 4].map(() => sender.sendReply(ref(t, row.id))));
      expect(outcomes.filter((o) => o === 'sent')).toHaveLength(1);
      expect(raws).toHaveLength(before + 1);

      const queued = await write(t, c);
      const job = { ...ref(t, queued.id), actorUserId: t.ownerId, requestId: 'test' };
      await app.get(ReplyJobs).enqueueReply(job);
      await app.get(ReplyJobs).enqueueReply(job);
      const done = await waitFor(
        () => replyRow(queued.id),
        (r) => r.status !== 'QUEUED',
      );
      expect(done.status).toBe('SENT');
      expect(raws).toHaveLength(before + 2);
    });

    it('never resends after a crash: found in Sent is sent, not found is shown as failed', async () => {
      const t = await tenant();
      const c = await thread(t);
      const row = await write(t, c);
      const before = raws.length;
      mail.scriptSends(t.mailboxId, { kind: 'accept-then-throw' });
      expect(await sender.sendReply(ref(t, row.id))).toBe('uncertain');
      expect(await sender.sendReply(ref(t, row.id))).toBe('duplicate');
      expect(await replyRow(row.id)).toMatchObject({ status: 'QUEUED' });
      expect(await sender.resolveStuck((await sentFor(row.id))[0]!)).toBe('SENT');
      expect(await replyRow(row.id)).toMatchObject({ status: 'SENT' });
      expect(await taskRow(c)).toMatchObject({ status: 'DONE' });

      const lost = await write(t, c);
      mail.scriptSends(t.mailboxId, { kind: 'lost' });
      expect(await sender.sendReply(ref(t, lost.id))).toBe('uncertain');
      expect(await sender.resolveStuck((await sentFor(lost.id))[0]!)).toBe('FAILED');
      expect(await replyRow(lost.id)).toMatchObject({
        status: 'FAILED',
        reasonCode: 'NOT_DELIVERED',
      });
      expect(await sender.sendReply(ref(t, lost.id))).toBe('skipped');
      expect(raws).toHaveLength(before + 2);
      expect(await conversationRow(c)).toMatchObject({ status: 'OPEN', isUnread: true });
    });

    it.each<[string, string, (t: Tenant, c: Thread) => Promise<unknown>]>([
      [
        'a suppressed address',
        'SUPPRESSED',
        (t, c) =>
          prisma.suppression.create({
            data: { workspaceId: t.workspaceId, domain: c.email.split('@')[1]!, reason: 'MANUAL' },
          }),
      ],
      [
        'a disconnected mailbox',
        'MAILBOX_NOT_CONNECTED',
        (t) =>
          prisma.inboxConnection.update({
            where: { id: t.mailboxId },
            data: { status: 'DISCONNECTED' },
          }),
      ],
      [
        'a suspended workspace',
        'WORKSPACE_BLOCKED',
        (t) =>
          prisma.workspace.update({
            where: { id: t.workspaceId },
            data: { sendingStanding: 'SUSPENDED' },
          }),
      ],
    ])('is blocked by %s and says so', async (_name, reason, arrange) => {
      const t = await tenant();
      const c = await thread(t);
      const row = await write(t, c);
      await arrange(t, c);
      const before = raws.length;
      expect(await sender.sendReply(ref(t, row.id))).toBe('blocked');
      expect(raws).toHaveLength(before);
      expect(await sentFor(row.id)).toHaveLength(0);
      expect(await replyRow(row.id)).toMatchObject({ status: 'BLOCKED', reasonCode: reason });
      expect(await taskRow(c)).toMatchObject({ status: 'OPEN' });
    });

    it('is blocked by the kill switch of the workspace (SP-02)', async () => {
      const t = await tenant();
      const c = await thread(t);
      const row = await write(t, c);
      await app
        .get(KillSwitchAdmin)
        .set(
          { scope: 'SENDING_WORKSPACE', workspaceId: t.workspaceId, target: null, reason: 'test' },
          null,
          {},
        );
      expect(await sender.sendReply(ref(t, row.id))).toBe('blocked');
      expect(await replyRow(row.id)).toMatchObject({ reasonCode: 'SENDING_OFF' });
    });

    it('a hard bounce suppresses the address and brings the conversation back', async () => {
      const t = await tenant();
      const now = await thread(t);
      const refused = await write(t, now);
      mail.scriptSends(t.mailboxId, {
        kind: 'failure',
        failure: {
          transport: 'SMTP',
          stage: 'ENVELOPE',
          responseCode: 550,
          enhancedStatus: '5.1.1',
          code: null,
          noReply: false,
        },
      });
      expect(await sender.sendReply(ref(t, refused.id))).toBe('failed');

      const later = await thread(t);
      const reported = await write(t, later);
      expect(await sender.sendReply(ref(t, reported.id))).toBe('sent');
      const [message] = await sentFor(reported.id);
      const dsn = {
        workspaceId: t.workspaceId,
        rfcMessageId: message!.rfcMessageId,
        recipient: later.email,
        status: '5.1.1',
        action: 'failed',
        dsnMessageId: `<dsn-${suffix}@mailer.test>`,
      };
      expect(await app.get(BounceProcessor).recordDsn(dsn, new Date())).toBe('HARD');

      for (const [c, row] of [
        [now, refused],
        [later, reported],
      ] as const) {
        expect(await replyRow(row.id)).toMatchObject({ status: 'FAILED', reasonCode: 'BOUNCED' });
        expect(await conversationRow(c)).toMatchObject({ status: 'OPEN', isUnread: true });
        expect(
          await prisma.suppression.count({
            where: {
              workspaceId: t.workspaceId,
              emailNormalized: c.email,
              reason: 'HARD_BOUNCE',
            },
          }),
        ).toBe(1);
      }
      // The campaign's bounce rate is about campaign emails only.
      expect(await prisma.messageEvent.count({ where: { workspaceId: t.workspaceId } })).toBe(0);
    });

    it('a newer message of the person keeps the task open', async () => {
      const t = await tenant();
      const c = await thread(t);
      const row = await write(t, c);
      await prisma.message.create({
        data: {
          workspaceId: t.workspaceId,
          conversationId: c.conversationId,
          inboxConnectionId: t.mailboxId,
          direction: 'INBOUND',
          status: 'RECEIVED',
          inboundKind: 'REPLY',
          rfcMessageId: `<${randomUUID()}@prospect.test>`,
          fromEmail: c.email,
          bodyText: 'One more thing',
          receivedAt: new Date(),
          createdAt: new Date(Date.now() + 1000),
        },
      });
      expect(await sender.sendReply(ref(t, row.id))).toBe('sent');
      expect(await conversationRow(c)).toMatchObject({ status: 'OPEN' });
      expect(await taskRow(c)).toMatchObject({ status: 'OPEN' });
    });

    it('reply-send-pending finds a lost job; a day later it is not sent any more', async () => {
      const t = await tenant();
      const old = new Date(Date.now() - 5 * 60_000);
      const lost = await write(t, await thread(t), { createdAt: old, updatedAt: old });
      const expired = await write(t, await thread(t), {
        createdAt: new Date(Date.now() - 25 * 3_600_000),
        updatedAt: old,
      });
      await app.get(ReplySendPendingReconciler).run();
      const settled = (id: string) =>
        waitFor(
          () => replyRow(id),
          (r) => r.status !== 'QUEUED',
        );
      expect((await settled(lost.id)).status).toBe('SENT');
      expect(await settled(expired.id)).toMatchObject({ status: 'FAILED', reasonCode: 'EXPIRED' });
    });
  });

  describe('suggested replies (INB-05)', () => {
    it('stores a text with the booking link and charges one credit, once', async () => {
      const t = await tenant({ credits: 5 });
      const c = await thread(t);
      const s = await suggestion(t, c);
      const job = {
        workspaceId: t.workspaceId,
        suggestionId: s.id,
        actorUserId: null,
        requestId: 'test',
      };
      expect(await suggester.run(job)).toBe('ready');
      const row = await suggestionRow(s.id);
      expect(row).toMatchObject({ status: 'READY', failureCode: null });
      expect(row.bodyText).toContain('Hi Lee');
      expect(row.bodyText).toContain(BOOKING);
      expect(row.aiRunId).not.toBeNull();
      expect(await suggester.run(job)).toBe('skipped');
      expect(await charged(t)).toEqual(['SETTLED']);
    });

    it('zero credits: no text, a clear reason and no charge', async () => {
      const t = await tenant();
      const s = await suggestion(t, await thread(t));
      const job = {
        workspaceId: t.workspaceId,
        suggestionId: s.id,
        actorUserId: null,
        requestId: 'test',
      };
      expect(await suggester.run(job)).toBe('failed');
      expect(await suggestionRow(s.id)).toMatchObject({
        status: 'FAILED',
        failureCode: 'NO_CREDITS',
        bodyText: null,
      });
    });

    it('releases the credit when the text breaks the rules or the provider is down', async () => {
      const t = await tenant({ credits: 5 });
      const run = (id: string, finalAttempt = true) =>
        suggester.run(
          { workspaceId: t.workspaceId, suggestionId: id, actorUserId: null, requestId: 'test' },
          { finalAttempt },
        );
      const bad = { text: JSON.stringify({ body: 'See https://evil.example/pay for 90% off.' }) };
      ai.script('reply.suggest', bad, bad);
      const blocked = await suggestion(t, await thread(t));
      expect(await run(blocked.id)).toBe('failed');
      expect(await suggestionRow(blocked.id)).toMatchObject({
        failureCode: 'NOT_USABLE',
        bodyText: null,
      });
      expect(await charged(t)).toEqual(['RELEASED']);

      const down = vi.spyOn(ai, 'complete').mockRejectedValue(new Error('down'));
      const waits = await suggestion(t, await thread(t));
      await expect(run(waits.id, false)).rejects.toBeInstanceOf(RetryableSuggestError);
      expect(await suggestionRow(waits.id)).toMatchObject({ status: 'PENDING' });
      expect(await run(waits.id)).toBe('failed');
      down.mockRestore();
      expect(await suggestionRow(waits.id)).toMatchObject({ failureCode: 'AI_UNAVAILABLE' });
      expect(new Set(await charged(t))).toEqual(new Set(['RELEASED']));
    });

    it('writes nothing for a suppressed person', async () => {
      const t = await tenant({ credits: 5 });
      const c = await thread(t);
      await prisma.suppression.create({
        data: { workspaceId: t.workspaceId, domain: c.email.split('@')[1]!, reason: 'MANUAL' },
      });
      const s = await suggestion(t, c);
      expect(
        await suggester.run({
          workspaceId: t.workspaceId,
          suggestionId: s.id,
          actorUserId: null,
          requestId: 'test',
        }),
      ).toBe('failed');
      expect(await charged(t)).toEqual([]);
    });

    it('reply-suggestion-stuck runs a lost one and gives up an old one', async () => {
      const t = await tenant({ credits: 5 });
      const old = new Date(Date.now() - 5 * 60_000);
      const lost = await suggestion(t, await thread(t), { createdAt: old, updatedAt: old });
      const given = await suggestion(t, await thread(t), {
        createdAt: new Date(Date.now() - 20 * 60_000),
        updatedAt: old,
      });
      await app.get(ReplySuggestionStuckReconciler).run();
      expect(await suggestionRow(given.id)).toMatchObject({
        status: 'FAILED',
        failureCode: 'AI_UNAVAILABLE',
      });
      const done = await waitFor(
        () => suggestionRow(lost.id),
        (r) => r.status !== 'PENDING',
      );
      expect(done.status).toBe('READY');
    });
  });
});
