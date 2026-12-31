// PRD NOT-01 AC1 and NOT-02 AC1 in the worker (P4.3, ADR-0067): the daily digest (who, when, what,
// once a day also after a failed send), finished jobs, credit notices and the reconcilers.
import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JOB_NAMES, type JobEnvelope, QUEUE_NAMES } from '@lga/contracts';
import {
  CaptureSystemMailer,
  createJobEnvelope,
  DigestService,
  EntitlementService,
  JobFinishedListener,
  loadWorkerEnv,
  NotificationEmailPendingReconciler,
  NotificationsPurgeReconciler,
  PrismaService,
  QueueRegistry,
  SYSTEM_MAILER,
  type SystemMailer,
  UsageAlerts,
} from '@lga/core';
import { localDate, sleep } from '@lga/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';

const tag = randomBytes(4).toString('hex');
let failNext = false;
const capture = new CaptureSystemMailer();
const mailer: SystemMailer = {
  send: (email) => {
    if (failNext) {
      failNext = false;
      return Promise.reject(new Error('mail server down'));
    }
    return capture.send(email);
  },
};

let app: INestApplicationContext;
let prisma: PrismaService;
let digest: DigestService;
let ws: string;
const users: Record<
  'owner' | 'member' | 'reader',
  { id: string; email: string; memberId: string }
> = {} as never;
let mailboxId: string;

/** 08:00 in Kolkata, today. */
const TZ = 'Asia/Kolkata';
const today = localDate(new Date(), TZ);
const morning = new Date(`${today}T08:00:00+05:30`);
const earlier = new Date(morning.getTime() - 3 * 3_600_000);

const envelope = (memberId: string, day = today): JobEnvelope =>
  createJobEnvelope({
    workspaceId: ws,
    requestId: 'it',
    actorUserId: null,
    entity: { type: 'workspace_member', id: memberId },
    args: { localDate: day },
  });

async function openReply(over: {
  name: string;
  assignee?: string;
  createdAt?: Date;
  snoozedUntil?: Date;
  type?: 'RESPOND_TO_REPLY' | 'REVIEW_CLASSIFICATION';
}) {
  const email = `${randomBytes(5).toString('hex')}@prospect.example`;
  const contact = await prisma.contact.create({
    data: {
      workspaceId: ws,
      fullName: over.name,
      email,
      emailNormalized: email,
      lawfulBasis: 'LEGITIMATE_INTEREST',
      source: 'DISCOVERY',
    },
  });
  const conversation = await prisma.conversation.create({
    data: {
      workspaceId: ws,
      inboxConnectionId: mailboxId,
      contactId: contact.id,
      snoozedUntil: over.snoozedUntil ?? null,
    },
  });
  const message = await prisma.message.create({
    data: {
      workspaceId: ws,
      conversationId: conversation.id,
      inboxConnectionId: mailboxId,
      contactId: contact.id,
      direction: 'INBOUND',
      status: 'RECEIVED',
      inboundKind: 'REPLY',
      rfcMessageId: `<${randomUUID()}@prospect.example>`,
      fromEmail: email,
      toEmails: ['sam@inbox.test'],
      bodyText: 'SECRET REPLY TEXT',
      receivedAt: earlier,
    },
  });
  await prisma.replyClassification.create({
    data: {
      workspaceId: ws,
      messageId: message.id,
      category: 'QUESTION',
      confidence: '0.900',
      summary: 'S',
    },
  });
  await prisma.task.create({
    data: {
      workspaceId: ws,
      type: over.type ?? 'RESPOND_TO_REPLY',
      conversationId: conversation.id,
      messageId: message.id,
      assigneeUserId: over.assignee ?? null,
      createdAt: over.createdAt ?? earlier,
    },
  });
  return conversation.id;
}
/** Waits for this many emails of a template, so that none arrives during the next test. */
const delivered = async (email: string, template: string, count: number) => {
  const mails = () => capture.to(email).filter((m) => m.template === template);
  for (let i = 0; i < 150 && mails().length < count; i++) await sleep(100);
  expect(mails()).toHaveLength(count);
  return mails();
};
const digests = (email: string) => capture.to(email).filter((m) => m.template === 'reply.digest');

beforeAll(async () => {
  const env = loadWorkerEnv({
    ...process.env,
    APP_ENV: 'test',
    LOG_LEVEL: 'error',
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
  digest = app.get(DigestService);
  // The live dispatcher would race with the fixed clock of these tests.
  await app
    .get(QueueRegistry)
    .get(QUEUE_NAMES.notifications)
    .removeJobScheduler('notify-digest-dispatch');
  ws = (
    await prisma.workspace.create({
      data: {
        name: `Digest ${tag}`,
        slug: `digest-${tag}`,
        planKey: 'growth',
        status: 'ACTIVE',
        defaultTimezone: TZ,
      },
    })
  ).id;
  for (const [key, roleKey] of [
    ['owner', 'OWNER'],
    ['member', 'MEMBER'],
    ['reader', 'READ_ONLY'],
  ] as const) {
    const email = `${key}-${tag}@digest-it.test`;
    const user = await prisma.user.create({
      data: { email, emailNormalized: email, name: key, emailVerifiedAt: new Date() },
    });
    const m = await prisma.workspaceMember.create({
      data: { workspaceId: ws, userId: user.id, roleKey },
    });
    users[key] = { id: user.id, email, memberId: m.id };
  }
  mailboxId = (
    await prisma.inboxConnection.create({
      data: {
        workspaceId: ws,
        ownerUserId: users.member.id,
        provider: 'SMTP_IMAP',
        status: 'PAUSED',
        emailAddress: `box-${tag}@digest-it.test`,
        emailNormalized: `box-${tag}@digest-it.test`,
        dailyLimit: 30,
      },
    })
  ).id;
});

beforeEach(async () => {
  capture.clear();
  failNext = false;
  await prisma.task.deleteMany({ where: { workspaceId: ws } });
  await prisma.notification.deleteMany({ where: { workspaceId: ws } });
  await prisma.workspaceMember.updateMany({
    where: { workspaceId: ws },
    data: { digestSentOn: null, notificationPreferences: {} },
  });
});

afterAll(async () => {
  await prisma.workspace.deleteMany({ where: { id: ws } });
  await prisma.user.deleteMany({ where: { email: { endsWith: `${tag}@digest-it.test` } } });
  await app.close();
});

describe('the daily digest (NOT-02 AC1)', () => {
  it('names the open replies of the member and the unassigned ones, never the text', async () => {
    const mine = await openReply({ name: 'Mine Lee', assignee: users.member.id });
    await openReply({ name: 'Nobody Ann', type: 'REVIEW_CLASSIFICATION' });
    await openReply({ name: 'Owners Bob', assignee: users.owner.id });
    await openReply({ name: 'Snoozed Kim', snoozedUntil: new Date(Date.now() + 9e8) });
    await openReply({ name: 'Late Max', createdAt: new Date(morning.getTime() - 60_000) });

    expect(await digest.deliver(envelope(users.member.memberId), morning)).toBe('sent');
    const [email] = digests(users.member.email);
    expect(email!.subject).toBe('2 replies need your attention');
    expect(email!.text).toContain('Mine Lee: Question');
    expect(email!.text).toContain(`/digest-${tag}/inbox?c=${mine}`);
    expect(email!.text).toContain('Nobody Ann: Needs review');
    for (const no of ['Owners Bob', 'Snoozed Kim', 'Late Max', 'SECRET', '@prospect.example'])
      expect(email!.text).not.toContain(no);
  });

  it('goes out once a day, also when two jobs run together', async () => {
    await openReply({ name: 'A' });
    const job = envelope(users.member.memberId);
    const results = await Promise.all([digest.deliver(job, morning), digest.deliver(job, morning)]);
    expect(results.sort()).toEqual(['sent', 'skipped']);
    expect(await digest.deliver(job, morning)).toBe('skipped');
    expect(digests(users.member.email)).toHaveLength(1);
  });

  it('is retried when the mail server refuses it', async () => {
    await openReply({ name: 'A' });
    const job = envelope(users.member.memberId);
    failNext = true;
    await expect(digest.deliver(job, morning)).rejects.toThrow('mail server down');
    expect(await digest.deliver(job, morning)).toBe('sent');
  });

  it('shows ten names and counts the rest', async () => {
    for (let i = 0; i < 12; i++) await openReply({ name: `Person ${i}` });
    await digest.deliver(envelope(users.member.memberId), morning);
    const [email] = digests(users.member.email);
    expect(email!.text.match(/Person \d+: Question/g)).toHaveLength(10);
    expect(email!.text).toContain('And 2 more in the inbox.');
  });

  it('is skipped with nothing open, when turned off, for read-only members and after noon', async () => {
    const job = envelope(users.member.memberId);
    expect(await digest.deliver(job, morning)).toBe('skipped');
    await openReply({ name: 'A' });
    expect(await digest.deliver(envelope(users.reader.memberId), morning)).toBe('skipped');
    expect(await digest.deliver(job, new Date(morning.getTime() + 5 * 3_600_000))).toBe('skipped');
    await prisma.workspaceMember.update({
      where: { id: users.member.memberId },
      data: { notificationPreferences: { dailyDigest: false } },
    });
    expect(await digest.deliver(job, morning)).toBe('skipped');
    expect(capture.outbox).toHaveLength(0);
  });

  it('dispatches one job with ids only per member who is due', async () => {
    await openReply({ name: 'Dispatch Dee' });
    const queue = app.get(QueueRegistry).get(QUEUE_NAMES.notifications);
    await queue.pause();
    try {
      await digest.dispatch(morning);
      await digest.dispatch(morning);
      const jobs = (await queue.getJobs(['waiting', 'delayed'])).filter(
        (j) => j.name === JOB_NAMES.notifyDigest && (j.data as JobEnvelope).workspaceId === ws,
      );
      expect(jobs.map((j) => (j.data as JobEnvelope).entity.id).sort()).toEqual(
        [users.owner.memberId, users.member.memberId].sort(),
      );
      expect(JSON.stringify(jobs.map((j) => j.data as unknown))).not.toMatch(/Dee|@/);
      for (const j of jobs) await j.remove();
    } finally {
      await queue.resume();
    }
  });
});

describe('notices from the worker (NOT-01 AC1)', () => {
  const rows = (type: string) => prisma.notification.findMany({ where: { workspaceId: ws, type } });

  it('a finished import tells the person who started it, once', async () => {
    const batch = await prisma.importBatch.create({
      data: {
        workspaceId: ws,
        createdByUserId: users.member.id,
        fileName: 'leads.csv',
        status: 'COMPLETED',
        fileStorageKey: `it/${tag}`,
        fileSha256: '0'.repeat(64),
        fileSizeBytes: 10,
        rowsImported: 4,
        lawfulBasis: 'LEGITIMATE_INTEREST',
        sourceDescription: 'Test',
        attestedByUserId: users.member.id,
        attestedAt: new Date(),
      },
    });
    const event = {
      workspaceId: ws,
      importBatchId: batch.id,
      status: 'COMPLETED' as const,
      actorUserId: null,
    };
    await app.get(JobFinishedListener).onImport(event);
    await app.get(JobFinishedListener).onImport(event);
    expect(await rows('import.finished')).toMatchObject([
      { userId: users.member.id, refs: { importBatchId: batch.id }, emailRequestedAt: null },
    ]);
    await prisma.importBatch.deleteMany({ where: { workspaceId: ws } });
  });

  it('credits running low, then empty, tell the Owner once per credit period', async () => {
    const alerts = app.get(UsageAlerts);
    const grant = await prisma.creditGrant.create({
      data: {
        workspaceId: ws,
        source: 'ADJUSTMENT',
        grantedMillicredits: 100_000n,
        remainingMillicredits: 21_000n,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const left = async (remainingMillicredits: bigint) => {
      await prisma.creditGrant.update({
        where: { id: grant.id },
        data: { remainingMillicredits },
      });
      await alerts.run();
      await alerts.run();
      return [(await rows('credits.low')).length, (await rows('credits.empty')).length];
    };
    expect(await left(21_000n)).toEqual([0, 0]);
    expect(await left(20_000n)).toEqual([1, 0]);
    expect(await left(999n)).toEqual([1, 1]);
    expect((await rows('credits.empty'))[0]!.userId).toBe(users.owner.id);
    await prisma.creditGrant.deleteMany({ where: { workspaceId: ws } });
  });

  describe('usage warnings (PRD §8.3, BIL-03 AC4, ADR-0070)', () => {
    const run = () => app.get(UsageAlerts).run();
    const limit = async (key: string, value: bigint | null) => {
      await prisma.entitlement.deleteMany({ where: { workspaceId: ws, key } });
      await prisma.entitlement.create({
        data: { workspaceId: ws, key, value, source: 'OVERRIDE' },
      });
      await app.get(EntitlementService).invalidate(ws);
    };
    const send = (quantity: number) =>
      prisma.usageLedger.create({
        data: {
          workspaceId: ws,
          metric: 'EMAIL_SENT',
          action: 'EMAIL_SENT',
          quantity: BigInt(quantity),
          status: 'SETTLED',
          period: new Date().toISOString().slice(0, 7),
          idempotencyKey: `seed_${randomUUID()}`,
        },
      });

    beforeEach(async () => {
      await prisma.usageLedger.deleteMany({ where: { workspaceId: ws } });
      await prisma.contact.deleteMany({
        where: { workspaceId: ws, conversations: { none: {} }, messages: { none: {} } },
      });
      await limit('emailsPerMonth', 10n);
      await limit('contactsStored', null);
    });
    afterAll(async () => {
      await prisma.usageLedger.deleteMany({ where: { workspaceId: ws } });
      await prisma.entitlement.deleteMany({ where: { workspaceId: ws } });
      await app.get(EntitlementService).invalidate(ws);
    });

    it('emails: silent below 80%, once at 80%, again for a bigger limit; the Owner only', async () => {
      await send(7);
      await run();
      expect(await rows('usage.emails_low')).toHaveLength(0);
      await send(1);
      await run();
      await run();
      const low = await rows('usage.emails_low');
      expect(low).toHaveLength(1);
      expect(low[0]).toMatchObject({ userId: users.owner.id, refs: { used: 8, limit: 10 } });
      await limit('emailsPerMonth', 20n);
      await send(8);
      await run();
      expect(await rows('usage.emails_low')).toHaveLength(2);
      await delivered(users.owner.email, 'usage.emails_low', 2);
    });

    it('sends the email with numbers and a link, unless the Owner turned it off', async () => {
      await send(8);
      await run();
      const [email] = await delivered(users.owner.email, 'usage.emails_low', 1);
      expect(email?.text).toContain('8 of 10 emails sent.');
      expect(email?.text).toContain(`/digest-${tag}/billing`);

      capture.clear();
      await prisma.notification.deleteMany({ where: { workspaceId: ws } });
      await prisma.workspaceMember.update({
        where: { id: users.owner.memberId },
        data: { notificationPreferences: { emails: { 'usage.emails_low': false } } },
      });
      await run();
      expect(await rows('usage.emails_low')).toMatchObject([{ emailRequestedAt: null }]);
      await sleep(1000);
      expect(capture.to(users.owner.email)).toHaveLength(0);
    });

    it('at 100%: one email that cannot be turned off, and no late 80% notice', async () => {
      await prisma.workspaceMember.update({
        where: { id: users.owner.memberId },
        data: { notificationPreferences: { emails: { 'usage.emails_reached': false } } },
      });
      await send(10);
      await run();
      // Nothing was paused yet, so nothing stopped.
      expect(await rows('usage.emails_reached')).toHaveLength(0);
      await Promise.all([1, 2].map(() => app.get(UsageAlerts).emailsReached(ws)));
      await run();
      expect(await rows('usage.emails_reached')).toHaveLength(1);
      expect(await rows('usage.emails_low')).toHaveLength(0);
      await sleep(1500);
      await delivered(users.owner.email, 'usage.emails_reached', 1);
      // A released send brings it back under the limit: still no 80% notice.
      await prisma.usageLedger.updateMany({ where: { workspaceId: ws }, data: { quantity: 9n } });
      await run();
      expect(await rows('usage.emails_low')).toHaveLength(0);
    });

    it('contacts: from 90%, and nothing for a read-only workspace', async () => {
      const stored = await prisma.contact.count({ where: { workspaceId: ws, deletedAt: null } });
      const add = (n: number) =>
        prisma.contact.createMany({
          data: Array.from({ length: n }, (_, i) => ({
            workspaceId: ws,
            fullName: `C ${i}`,
            lawfulBasis: 'LEGITIMATE_INTEREST' as const,
            source: 'DISCOVERY' as const,
          })),
        });
      await limit('contactsStored', BigInt(stored + 100));
      const until = Math.ceil((stored + 100) * 0.9) - stored;
      await add(until - 1);
      await run();
      expect(await rows('usage.contacts_high')).toHaveLength(0);
      await add(1);
      await prisma.workspace.update({ where: { id: ws }, data: { status: 'READ_ONLY' } });
      await run();
      expect(await rows('usage.contacts_high')).toHaveLength(0);
      await prisma.workspace.update({ where: { id: ws }, data: { status: 'ACTIVE' } });
      await run();
      await run();
      expect(await rows('usage.contacts_high')).toHaveLength(1);
    });
  });

  it('queues lost emails, gives up after a day and purges after 90 days', async () => {
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const add = (emailRequestedAt: Date | null, createdAt = new Date()) =>
      prisma.notification.create({
        data: {
          workspaceId: ws,
          userId: users.member.id,
          type: 'mailbox.attention',
          refs: { mailboxId },
          dedupeKey: randomUUID(),
          emailRequestedAt,
          createdAt,
        },
      });
    const [lost, fresh, stale, old] = [
      await add(ago(5)),
      await add(ago(0)),
      await add(ago(25 * 60)),
      await add(null, ago(91 * 24 * 60)),
    ];
    await app.get(NotificationEmailPendingReconciler).run();
    const pending = async (id: string) =>
      (await prisma.notification.findUniqueOrThrow({ where: { id } })).emailRequestedAt !== null;
    expect([await pending(lost.id), await pending(fresh.id), await pending(stale.id)]).toEqual([
      false,
      true,
      false,
    ]);
    for (let i = 0; i < 60 && capture.to(users.member.email).length === 0; i++) await sleep(100);
    expect(
      capture.to(users.member.email).filter((m) => m.template === 'mailbox.attention'),
    ).toHaveLength(1);
    await app.get(NotificationsPurgeReconciler).run();
    expect(await prisma.notification.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await prisma.notification.findUnique({ where: { id: lost.id } })).not.toBeNull();
  });
});
