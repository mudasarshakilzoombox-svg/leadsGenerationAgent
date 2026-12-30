import { randomBytes } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
import {
  createTenantClient,
  DraftGenerationResumeReconciler,
  DraftGenerationRunner,
  DraftGenerationStuckReconciler,
  DraftJobs,
  loadWorkerEnv,
  PrismaService,
  QueueRegistry,
  SuppressionWriter,
  syncCatalogs,
} from '@lga/core';
import { sleep } from '@lga/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';

const DAY = 86_400_000;

/**
 * Copywriter drafts end to end on real PostgreSQL and Valkey (PRD CAM-04, CAM-05, APR-02;
 * ADR-0058) with the fake AI provider: one credit per stored clean draft, fact ids mapped back,
 * PRE-13 suppression without a charge, the out-of-credits pause and resume, L0 templates for free
 * (a placeholder is kept as a blocking issue) and the stuck-generation reconciler.
 */
describe('Copywriter drafts worker', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  let runner: DraftGenerationRunner;
  let workspaceId: string;
  let otherWorkspaceId: string;
  let ownerId: string;
  let campaignId: string;
  let stepIds: string[];
  let mailboxId: string;
  let companyId: string;
  let factId: string;
  const suffix = randomBytes(4).toString('hex');

  const ref = (draftId: string) => ({
    workspaceId,
    draftId,
    actorUserId: ownerId,
    requestId: 'drafts-it',
  });

  async function recipient(key: string, email = `${key}-${suffix}@acme-drafts.test`) {
    const contact = await prisma.contact.create({
      data: {
        workspaceId,
        companyId,
        firstName: key,
        fullName: `${key} Person`,
        title: 'Head of Support',
        seniority: 'DIRECTOR',
        email,
        emailNormalized: email,
        emailStatus: 'VALID',
        country: 'GB',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'DISCOVERY',
      },
    });
    const icp = await prisma.campaign.findUniqueOrThrow({
      where: { id: campaignId },
      select: { icpId: true },
    });
    const lead = await prisma.lead.create({
      data: { workspaceId, contactId: contact.id, icpId: icp.icpId, tier: 'A' },
    });
    return prisma.campaignRecipient.create({
      data: { workspaceId, campaignId, leadId: lead.id, contactId: contact.id },
    });
  }

  async function pendingDraft(recipientId: string, origin: 'AI' | 'TEMPLATE' = 'AI', step = 0) {
    return prisma.messageDraft.create({
      data: {
        workspaceId,
        recipientId,
        stepId: stepIds[step]!,
        subject: '',
        bodyText: '',
        origin,
      },
    });
  }

  const ledger = (draft: { recipientId: string; stepId: string; version: number }) =>
    prisma.usageLedger.findMany({
      where: {
        workspaceId,
        idempotencyKey: { contains: `draft_${draft.recipientId}_${draft.stepId}_${draft.version}` },
      },
    });

  async function setCredits(millicredits: bigint) {
    await prisma.creditGrant.updateMany({
      where: { workspaceId },
      data: { remainingMillicredits: millicredits },
    });
  }

  beforeAll(async () => {
    const env = loadWorkerEnv({
      ...process.env,
      APP_ENV: 'test',
      LOG_LEVEL: 'warn',
      INTEGRATIONS_MODE: 'fake',
      AI_DISABLED: 'false',
      HEARTBEAT_INTERVAL_MS: '60000',
    });
    app = await Test.createTestingModule({
      imports: [WorkerModule.forRoot(env, { healthServer: false })],
    }).compile();
    await app.init();
    prisma = app.get(PrismaService);
    runner = app.get(DraftGenerationRunner);
    await syncCatalogs(prisma);
    for (const q of [QUEUE_NAMES.ai, QUEUE_NAMES.notifications])
      await app.get(QueueRegistry).get(q).drain(true);

    const owner = await prisma.user.create({
      data: {
        email: `drafts-${suffix}@fixture.test`,
        emailNormalized: `drafts-${suffix}@fixture.test`,
        name: 'Sam Lee',
      },
    });
    ownerId = owner.id;
    workspaceId = (
      await prisma.workspace.create({
        data: {
          name: 'Drafts Tenant',
          slug: `drafts-it-${suffix}`,
          planKey: 'trial',
          members: { create: { userId: ownerId, roleKey: 'OWNER' } },
        },
      })
    ).id;
    otherWorkspaceId = (
      await prisma.workspace.create({
        data: { name: 'Other', slug: `drafts-other-${suffix}`, planKey: 'trial' },
      })
    ).id;
    await prisma.creditGrant.create({
      data: {
        workspaceId,
        source: 'PLAN',
        grantedMillicredits: 20_000n,
        remainingMillicredits: 20_000n,
        expiresAt: new Date(Date.now() + 30 * DAY),
      },
    });
    const profile = await prisma.businessProfile.create({
      data: {
        workspaceId,
        name: 'Brightdesk',
        websiteUrl: 'https://brightdesk.test/',
        domain: `brightdesk-${suffix}.test`,
        status: 'READY',
        summary: 'Brightdesk is a help desk for mid-size SaaS support teams.',
        valueProposition: 'Answer tickets faster with AI-suggested replies.',
        proofPoints: [
          { text: 'Cuts first-response time by 35%.', kind: 'metric', sourceUrl: null },
        ],
      },
    });
    await prisma.offering.create({
      data: {
        workspaceId,
        businessProfileId: profile.id,
        type: 'PRODUCT',
        name: 'Brightdesk Help Desk',
        description: 'Shared inbox with suggested replies.',
      },
    });
    const icp = await prisma.icp.create({
      data: {
        workspaceId,
        businessProfileId: profile.id,
        name: 'Support leaders',
        status: 'ACTIVE',
        painPoints: ['Ticket backlogs'],
      },
    });
    const campaign = await prisma.campaign.create({
      data: {
        workspaceId,
        businessProfileId: profile.id,
        icpId: icp.id,
        name: 'Spring',
        createdByUserId: ownerId,
        bookingUrl: 'https://cal.example.com/sam',
      },
    });
    campaignId = campaign.id;
    stepIds = [];
    for (const [i, intent] of (['INTRO', 'FOLLOW_UP'] as const).entries()) {
      const s = await prisma.campaignStep.create({
        data: {
          workspaceId,
          campaignId,
          stepOrder: i + 1,
          intent,
          delayDays: i === 0 ? 0 : 3,
          threadMode: i === 0 ? 'NEW_THREAD' : 'REPLY_IN_THREAD',
        },
      });
      stepIds.push(s.id);
    }
    mailboxId = (
      await prisma.inboxConnection.create({
        data: {
          workspaceId,
          ownerUserId: ownerId,
          provider: 'SMTP_IMAP',
          status: 'CONNECTED',
          emailAddress: `sam-${suffix}@brightdesk.test`,
          emailNormalized: `sam-${suffix}@brightdesk.test`,
          displayName: 'Sam Lee',
          dailyLimit: 30,
        },
      })
    ).id;
    await prisma.campaignMailbox.create({
      data: { workspaceId, campaignId, inboxConnectionId: mailboxId },
    });
    companyId = (
      await prisma.company.create({
        data: { workspaceId, name: 'Acme Health', domain: `acme-drafts.test`, industry: 'Health' },
      })
    ).id;
    factId = (
      await prisma.researchFact.create({
        data: {
          workspaceId,
          companyId,
          type: 'NEWS',
          statement: 'Acme Health launched a patient app in March.',
          sourceUrl: 'https://acme-drafts.test/news',
          retrievedAt: new Date(),
          expiresAt: new Date(Date.now() + 30 * DAY),
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: { in: [workspaceId, otherWorkspaceId] } } });
    for (const q of [QUEUE_NAMES.ai, QUEUE_NAMES.notifications])
      await app.get(QueueRegistry).get(q).drain(true);
    await app.close();
  });

  it('writes a draft for review through the ai queue and charges 1 credit (CAM-04)', async () => {
    const r = await recipient('priya');
    const draft = await pendingDraft(r.id);
    await app.get(DraftJobs).enqueueMany([ref(draft.id)]);
    let row = await prisma.messageDraft.findUniqueOrThrow({ where: { id: draft.id } });
    for (let i = 0; i < 160 && row.status === 'PENDING_GENERATION'; i++) {
      await sleep(250);
      row = await prisma.messageDraft.findUniqueOrThrow({ where: { id: draft.id } });
    }
    expect(row).toMatchObject({ status: 'NEEDS_REVIEW', origin: 'AI', failureCode: null });
    expect(row.subject.length).toBeGreaterThan(0);
    expect(row.subject.length).toBeLessThanOrEqual(60);
    expect(row.bodyText).toContain('priya');
    expect(row.hasBlockingIssues).toBe(false);
    expect(row.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.factIds).toEqual([factId]);
    expect(row.aiRunId).not.toBeNull();
    // The sticky sender was assigned with the draft (CAM-07).
    const rec = await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: r.id } });
    expect(rec.inboxConnectionId).toBe(mailboxId);
    const entries = await ledger(row);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ status: 'SETTLED', quantity: 1000n, action: 'AI_DRAFT' });
    const ai = await prisma.aiRun.findUniqueOrThrow({ where: { id: row.aiRunId! } });
    expect(ai).toMatchObject({ taskKey: 'draft.generate', status: 'SUCCESS', workspaceId });

    // Redelivery does nothing and charges nothing more; other tenants see nothing.
    await expect(runner.run(ref(draft.id))).resolves.toBe('skipped');
    expect(await ledger(row)).toHaveLength(1);
    expect(await createTenantClient(prisma, otherWorkspaceId).messageDraft.count()).toBe(0);
  });

  it('never writes or charges for a suppressed lead (AIC-PRE-13)', async () => {
    const r = await recipient('blocked');
    await app
      .get(SuppressionWriter)
      .add(workspaceId, [{ kind: 'EMAIL', email: `blocked-${suffix}@acme-drafts.test` }], {
        reason: 'EXISTING_CUSTOMER',
        sourceType: 'manual',
        createdByUserId: ownerId,
      });
    const draft = await pendingDraft(r.id);
    await expect(runner.run(ref(draft.id))).resolves.toBe('failed');
    const row = await prisma.messageDraft.findUniqueOrThrow({ where: { id: draft.id } });
    expect(row).toMatchObject({ status: 'GENERATION_FAILED', failureCode: 'SUPPRESSED' });
    expect(await ledger(row)).toHaveLength(0);
  });

  it('pauses generation when credits run out, emails the Owner once, resumes with credits (CAM-04 AC4)', async () => {
    await setCredits(0n);
    const r = await recipient('broke');
    const draft = await pendingDraft(r.id);
    await expect(runner.run(ref(draft.id))).resolves.toBe('NO_CREDITS');
    await expect(runner.run(ref(draft.id))).resolves.toBe('NO_CREDITS');
    let campaign = await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } });
    expect(campaign.generationPausedReason).toBe('OUT_OF_CREDITS');
    expect(campaign.status).toBe('DRAFT');
    expect((await prisma.messageDraft.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe(
      'PENDING_GENERATION',
    );
    // The worker delivers notifications live, so look at every state.
    const jobs = await app
      .get(QueueRegistry)
      .get(QUEUE_NAMES.notifications)
      .getJobs(['waiting', 'active', 'completed', 'failed', 'delayed']);
    const notices = jobs.filter(
      (j) =>
        j.name === JOB_NAMES.notifyEmail &&
        (j.data as { args?: { template?: string; campaignId?: string } }).args?.template ===
          'campaign.drafts_out_of_credits' &&
        (j.data as { workspaceId?: string }).workspaceId === workspaceId,
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]!.data).toMatchObject({ entity: { type: 'user', id: ownerId } });

    // Still no credits: the reconciler leaves it paused.
    const resume = app.get(DraftGenerationResumeReconciler);
    expect((await resume.run()).acted).toBe(0);
    await setCredits(20_000n);
    expect((await resume.run()).acted).toBeGreaterThanOrEqual(1);
    campaign = await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } });
    expect(campaign.generationPausedReason).toBeNull();
    let row = await prisma.messageDraft.findUniqueOrThrow({ where: { id: draft.id } });
    for (let i = 0; i < 160 && row.status === 'PENDING_GENERATION'; i++) {
      await sleep(250);
      row = await prisma.messageDraft.findUniqueOrThrow({ where: { id: draft.id } });
    }
    expect(row.status).toBe('NEEDS_REVIEW');
  });

  it('L0 renders the step template for free; an unknown tag is kept as a blocking issue (APR-02)', async () => {
    await prisma.campaignStep.update({
      where: { id: stepIds[0]! },
      data: {
        subjectTemplate: 'Support at {{companyName}}',
        bodyTemplate: 'Hi {{firstName|there}},\n\nWould a short call help?\n\n{{senderName}}',
      },
    });
    await prisma.campaignStep.update({
      where: { id: stepIds[1]! },
      data: { subjectTemplate: 'Re: support', bodyTemplate: 'Hi {{nickname}}, any thoughts?' },
    });
    const r = await recipient('tpl');
    const clean = await pendingDraft(r.id, 'TEMPLATE', 0);
    await expect(runner.run(ref(clean.id))).resolves.toBe('stored');
    const row = await prisma.messageDraft.findUniqueOrThrow({ where: { id: clean.id } });
    expect(row).toMatchObject({
      status: 'NEEDS_REVIEW',
      origin: 'TEMPLATE',
      subject: 'Support at Acme Health',
      hasBlockingIssues: false,
      aiRunId: null,
    });
    expect(row.bodyText).toContain('Hi tpl,');
    expect(await ledger(row)).toHaveLength(0);

    const blocked = await pendingDraft(r.id, 'TEMPLATE', 1);
    await expect(runner.run(ref(blocked.id))).resolves.toBe('blocked');
    const kept = await prisma.messageDraft.findUniqueOrThrow({ where: { id: blocked.id } });
    expect(kept).toMatchObject({ status: 'NEEDS_REVIEW', hasBlockingIssues: true });
    expect((kept.lintWarnings as Array<{ code: string }>).map((i) => i.code)).toContain(
      'PLACEHOLDER',
    );
  });

  it("{{bookingLink}} is the campaign link, else the sender's own, else the workspace's (MTG-01)", async () => {
    const body = 'Hi {{firstName|there}},\n\nPick a time: {{bookingLink}}\n\n{{senderName}}';
    await prisma.campaignStep.update({
      where: { id: stepIds[0]! },
      data: { subjectTemplate: 'Support at {{companyName}}', bodyTemplate: body },
    });
    const before = await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } });
    const workspace = await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    await prisma.campaign.update({
      where: { id: campaignId },
      data: { autonomyLevel: 'L0', bookingUrl: null },
    });
    await prisma.inboxConnection.update({
      where: { id: mailboxId },
      data: { ownerUserId: ownerId },
    });
    let n = 0;
    const draft = async () => {
      const r = await recipient(`book${++n}`);
      const d = await pendingDraft(r.id, 'TEMPLATE', 0);
      const outcome = await runner.run(ref(d.id));
      const row = await prisma.messageDraft.findUniqueOrThrow({ where: { id: d.id } });
      return [outcome, /time: (\S+)/.exec(row.bodyText)?.[1]];
    };
    const setOwn = (bookingUrl: string | null) =>
      prisma.workspaceMember.updateMany({
        where: { workspaceId, userId: ownerId },
        data: { bookingUrl },
      });
    // No link anywhere: the tag stays and blocks approval.
    expect(await draft()).toEqual(['blocked', '{{bookingLink}}']);
    await prisma.workspace.update({
      where: { id: workspaceId },
      data: {
        settings: { ...(workspace.settings as object), bookingUrl: 'https://team.example/book' },
      },
    });
    expect(await draft()).toEqual(['stored', 'https://team.example/book']);
    await setOwn('https://cal.example/sam');
    expect(await draft()).toEqual(['stored', 'https://cal.example/sam']);
    await prisma.campaign.update({
      where: { id: campaignId },
      data: { bookingUrl: 'https://demo.example/spring' },
    });
    expect(await draft()).toEqual(['stored', 'https://demo.example/spring']);

    await setOwn(null);
    await prisma.campaign.update({
      where: { id: campaignId },
      data: { autonomyLevel: before.autonomyLevel, bookingUrl: before.bookingUrl },
    });
    await prisma.workspace.update({
      where: { id: workspaceId },
      data: { settings: workspace.settings as object },
    });
  });

  it('re-drives stuck drafts and gives up after two hours (draft-generation-stuck)', async () => {
    const r = await recipient('stuck');
    const fresh = await pendingDraft(r.id, 'AI', 1);
    const old = new Date(Date.now() - 20 * 60_000);
    await prisma.$executeRaw`UPDATE message_drafts SET updated_at = ${old} WHERE id = ${fresh.id}::uuid`;
    const r2 = await recipient('ancient');
    const ancient = await pendingDraft(r2.id, 'AI', 1);
    const older = new Date(Date.now() - 3 * 3_600_000);
    await prisma.$executeRaw`UPDATE message_drafts SET updated_at = ${older} WHERE id = ${ancient.id}::uuid`;

    const result = await app.get(DraftGenerationStuckReconciler).run();
    expect(result.acted).toBeGreaterThanOrEqual(2);
    expect(
      (await prisma.messageDraft.findUniqueOrThrow({ where: { id: ancient.id } })).status,
    ).toBe('GENERATION_FAILED');
    let row = await prisma.messageDraft.findUniqueOrThrow({ where: { id: fresh.id } });
    for (let i = 0; i < 160 && row.status === 'PENDING_GENERATION'; i++) {
      await sleep(250);
      row = await prisma.messageDraft.findUniqueOrThrow({ where: { id: fresh.id } });
    }
    expect(row.status).toBe('NEEDS_REVIEW');
  });
});
