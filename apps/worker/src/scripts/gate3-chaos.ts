/* eslint-disable no-console -- a command-line tool: printing the result is its job. */
// Gate 3 chaos helper (ROADMAP Phase 3 exit, ADR-0060, infra/runbooks/gate3-chaos.md). Driven by
// `infra/scripts/gate3-chaos.mjs`; fake mode only, never production. Commands:
//   seed --leads <n> --mailboxes <m>   a chaos workspace: m fake mailboxes, an active 2-step
//                                      campaign and n pending leads with approved drafts
//   drop-queues                        obliterate the campaign-scheduler and email-send queues
//                                      (Valkey loss: PostgreSQL must recover the work)
//   check --workspace <id>             duplicates in the database and in the fake Sent folders,
//                                      progress, stuck sends; exit 1 on a duplicate
//   cleanup --workspace <id>           delete the chaos workspace
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { type DynamicModule, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { QUEUE_NAMES } from '@lga/contracts';
import {
  AppConfigModule,
  createTenantClient,
  DatabaseModule,
  draftContentHash,
  FILE_STORAGE,
  fakeMailSentKey,
  type FileStorage,
  IntegrationsModule,
  loadWorkerEnv,
  LoggingModule,
  MailboxCredentials,
  PlatformServicesModule,
  PrismaService,
  QueueModule,
  QueueRegistry,
  RedisModule,
  syncCatalogs,
  type WorkerEnv,
} from '@lga/core';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALWAYS = { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59' };
const NAME_PREFIX = 'Gate 3 chaos';

@Module({})
class ChaosModule {
  static forRoot(env: WorkerEnv): DynamicModule {
    return {
      module: ChaosModule,
      imports: [
        AppConfigModule.forRoot(env),
        LoggingModule.forRoot('worker'),
        DatabaseModule.forRoot(),
        RedisModule.forRoot(),
        QueueModule.forRoot(),
        PlatformServicesModule.forRoot(),
        IntegrationsModule.forRoot(),
      ],
    };
  }
}

type App = Awaited<ReturnType<typeof NestFactory.createApplicationContext>>;

async function seed(app: App, leads: number, mailboxes: number): Promise<void> {
  const prisma = app.get(PrismaService);
  await syncCatalogs(prisma);
  const suffix = randomBytes(4).toString('hex');
  const email = `gate3-${suffix}@chaos.test`;
  const owner = await prisma.user.create({
    data: { email, emailNormalized: email, name: 'Chaos Owner' },
  });
  const ws = await prisma.workspace.create({
    data: {
      name: `${NAME_PREFIX} ${suffix}`,
      slug: `gate3-chaos-${suffix}`,
      planKey: 'growth',
      status: 'ACTIVE',
      legalName: 'Chaos Test Ltd',
      physicalAddress: { line1: '1 Test Street', city: 'London', country: 'GB' },
      privacyNoticeUrl: 'https://chaos.test/privacy',
      members: { create: { userId: owner.id, roleKey: 'OWNER' } },
    },
  });
  const profile = await prisma.businessProfile.create({
    data: {
      workspaceId: ws.id,
      name: 'Chaos Test',
      websiteUrl: 'https://chaos.test/',
      domain: `chaos-${suffix}.test`,
      status: 'READY',
    },
  });
  const icp = await prisma.icp.create({
    data: { workspaceId: ws.id, businessProfileId: profile.id, name: 'Chaos', status: 'ACTIVE' },
  });
  const campaign = await prisma.campaign.create({
    data: {
      workspaceId: ws.id,
      businessProfileId: profile.id,
      icpId: icp.id,
      name: 'Chaos campaign',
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
        delayDays: 0,
        businessDaysOnly: false,
        threadMode: i === 0 ? 'NEW_THREAD' : 'REPLY_IN_THREAD',
      },
    });
    stepIds.push(step.id);
  }
  const credentials = app.get(MailboxCredentials);
  for (let m = 0; m < mailboxes; m++) {
    const connectionId = randomUUID();
    const address = `sender${m + 1}-${suffix}@chaos.test`;
    await credentials.create(createTenantClient(prisma, ws.id), {
      id: connectionId,
      workspaceId: ws.id,
      ownerUserId: owner.id,
      config: {
        preset: 'generic',
        smtp: { host: 'smtp.chaos.test', port: 465, security: 'TLS' },
        imap: { host: 'imap.chaos.test', port: 993, security: 'TLS' },
        username: address,
      },
      password: 'fake_ok_chaos',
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
        displayName: `Sender ${m + 1}`,
        dailyLimit: 100,
        minIntervalSeconds: 1,
        // Alternate reliable and unreliable Sent copies, so both recovery paths run.
        smtpSavesSent: m % 2 === 0 ? true : null,
      },
    });
    await prisma.campaignMailbox.create({
      data: { workspaceId: ws.id, campaignId: campaign.id, inboxConnectionId: mailbox.id },
    });
  }
  const now = new Date();
  for (let n = 1; n <= leads; n++) {
    const address = `lead${n}-${suffix}@prospect${n}.chaos.test`;
    const contact = await prisma.contact.create({
      data: {
        workspaceId: ws.id,
        firstName: 'Lee',
        fullName: `Lee ${n}`,
        email: address,
        emailNormalized: address,
        emailStatus: 'VALID',
        emailVerifiedAt: now,
        country: 'GB',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'DISCOVERY',
      },
    });
    const lead = await prisma.lead.create({
      data: { workspaceId: ws.id, contactId: contact.id, icpId: icp.id, tier: 'A' },
    });
    const recipient = await prisma.campaignRecipient.create({
      data: {
        workspaceId: ws.id,
        campaignId: campaign.id,
        leadId: lead.id,
        contactId: contact.id,
        status: 'PENDING',
      },
    });
    for (let i = 0; i < stepIds.length; i++) {
      const subject = `Idea for Lee ${n}`;
      const bodyText = `Hi Lee,\n\nChaos step ${i + 1}.`;
      await prisma.messageDraft.create({
        data: {
          workspaceId: ws.id,
          recipientId: recipient.id,
          stepId: stepIds[i]!,
          subject,
          bodyText,
          status: 'APPROVED',
          contentHash: draftContentHash(subject, bodyText),
          approvedByUserId: owner.id,
          approvedAt: now,
        },
      });
    }
  }
  // The orchestrator reads this line.
  console.log(`WORKSPACE ${ws.id}`);
  console.log(`Seeded ${leads} leads × 2 steps over ${mailboxes} fake mailboxes.`);
}

async function dropQueues(app: App): Promise<void> {
  const queues = app.get(QueueRegistry);
  for (const name of [QUEUE_NAMES.campaignScheduler, QUEUE_NAMES.emailSend]) {
    await queues.get(name).obliterate({ force: true });
    console.log(`Obliterated queue ${name}`);
  }
}

async function sentIds(files: FileStorage, mailboxId: string): Promise<Set<string>> {
  const ids = new Set<string>();
  const key = fakeMailSentKey(mailboxId);
  if (!(await files.exists(key))) return ids;
  const lines = createInterface({ input: await files.get(key), crlfDelay: Infinity });
  for await (const line of lines) {
    try {
      const id = (JSON.parse(line) as { id?: unknown }).id;
      if (typeof id === 'string') ids.add(id);
    } catch {
      // a torn last line after a kill
    }
  }
  return ids;
}

async function check(app: App, workspaceId: string): Promise<boolean> {
  const prisma = app.get(PrismaService);
  const files = app.get<FileStorage>(FILE_STORAGE);
  const messages = await prisma.message.findMany({
    where: { workspaceId, direction: 'OUTBOUND' },
    select: {
      recipientId: true,
      stepId: true,
      status: true,
      rfcMessageId: true,
      inboxConnectionId: true,
      deliveryUnconfirmed: true,
      updatedAt: true,
    },
  });
  const mailboxes = await prisma.inboxConnection.findMany({
    where: { workspaceId },
    select: { id: true },
  });
  const delivered = new Set<string>();
  for (const m of mailboxes) for (const id of await sentIds(files, m.id)) delivered.add(id);

  const live = new Map<string, number>();
  const deliveredPer = new Map<string, number>();
  let sent = 0;
  let failed = 0;
  let sending = 0;
  let unconfirmed = 0;
  let unconfirmedNotDelivered = 0;
  let confirmedNotDelivered = 0;
  for (const m of messages) {
    const key = `${m.recipientId}/${m.stepId}`;
    if (m.status !== 'FAILED') live.set(key, (live.get(key) ?? 0) + 1);
    if (m.rfcMessageId && delivered.has(m.rfcMessageId))
      deliveredPer.set(key, (deliveredPer.get(key) ?? 0) + 1);
    if (m.status === 'SENT') sent++;
    if (m.status === 'FAILED') failed++;
    if (m.status === 'SENDING') sending++;
    if (m.status === 'SENT' && m.deliveryUnconfirmed) {
      unconfirmed++;
      if (!m.rfcMessageId || !delivered.has(m.rfcMessageId)) unconfirmedNotDelivered++;
    }
    if (m.status === 'SENT' && !m.deliveryUnconfirmed) {
      if (!m.rfcMessageId || !delivered.has(m.rfcMessageId)) confirmedNotDelivered++;
    }
  }
  const dbDuplicates = [...live.values()].filter((n) => n > 1).length;
  const deliveredDuplicates = [...deliveredPer.values()].filter((n) => n > 1).length;
  const recipients = await prisma.campaignRecipient.groupBy({
    by: ['status'],
    where: { workspaceId },
    _count: { _all: true },
  });
  const campaign = await prisma.campaign.findFirst({
    where: { workspaceId },
    select: { status: true },
  });
  const report = {
    campaign: campaign?.status ?? null,
    recipients: Object.fromEntries(recipients.map((r) => [r.status, r._count._all])),
    messages: { total: messages.length, sent, failed, sending, unconfirmed },
    deliveredMessageIds: delivered.size,
    dbDuplicates,
    deliveredDuplicates,
    confirmedNotDelivered,
    unconfirmedNotDelivered,
  };
  console.log(`REPORT ${JSON.stringify(report)}`);
  return dbDuplicates === 0 && deliveredDuplicates === 0 && confirmedNotDelivered === 0;
}

async function cleanup(app: App, workspaceId: string): Promise<void> {
  const prisma = app.get(PrismaService);
  const ws = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { name: true, members: { select: { userId: true } } },
  });
  if (!ws?.name.startsWith(NAME_PREFIX)) throw new Error('Not a Gate 3 chaos workspace');
  // Messages and events hold NoAction links to recipients; remove them first.
  await prisma.messageEvent.deleteMany({ where: { workspaceId } });
  await prisma.message.deleteMany({ where: { workspaceId } });
  await prisma.workspace.delete({ where: { id: workspaceId } });
  await prisma.user.deleteMany({ where: { id: { in: ws.members.map((m) => m.userId) } } });
  console.log(`Deleted chaos workspace ${workspaceId}`);
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      leads: { type: 'string', default: '60' },
      mailboxes: { type: 'string', default: '3' },
      workspace: { type: 'string' },
    },
  });
  const env = loadWorkerEnv(process.env);
  if (env.INTEGRATIONS_MODE !== 'fake' || env.APP_ENV === 'production') {
    console.error('The chaos run needs INTEGRATIONS_MODE=fake outside production.');
    return 2;
  }
  const needsWorkspace = command === 'check' || command === 'cleanup';
  if (needsWorkspace && !UUID.test(values.workspace ?? '')) {
    console.error(`${command} needs --workspace <uuid>`);
    return 2;
  }
  const app = await NestFactory.createApplicationContext(ChaosModule.forRoot(env), {
    logger: false,
  });
  try {
    switch (command) {
      case 'seed':
        await seed(app, Number(values.leads), Number(values.mailboxes));
        return 0;
      case 'drop-queues':
        await dropQueues(app);
        return 0;
      case 'check':
        return (await check(app, values.workspace!)) ? 0 : 1;
      case 'cleanup':
        await cleanup(app, values.workspace!);
        return 0;
      default:
        console.error('Usage: gate3-chaos.js seed|drop-queues|check|cleanup [options]');
        return 2;
    }
  } finally {
    await app.close();
  }
}

process.exitCode = await main();
