/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD INB-02 AC1/AC2 and INB-03 AC2 at the HTTP level (P4.1, ADR-0065): people confirm or change
// a category, what is taken back and what never is, inbox tasks, the filters, roles, cross-tenant
// 404s, the block on enrolling someone who said no (across ICP versions) and the reply email.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  CampaignSetupSchema,
  ConversationDetailSchema,
  type ConversationItem,
  type ReplyCategory,
  TaskSchema,
} from '@lga/contracts';
import { NotificationDispatcher } from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let ws: string;
let outsiderWs: string;
let profileId: string;
let oldIcpId: string;
let icpId: string;
let campaignId: string;
let mailboxId: string;
let counter = 0;

const path = (p = '', workspace = ws) => `/workspaces/${workspace}${p}`;
const idem = () => ({ 'Idempotency-Key': `inb-${randomBytes(8).toString('hex')}` });

/** A classified reply as the worker leaves it. */
async function reply(
  category: ReplyCategory,
  over: {
    confidence?: string;
    task?: 'RESPOND_TO_REPLY' | 'REVIEW_CLASSIFICATION';
    stage?: 'CONTACTED' | 'INTERESTED' | 'NOT_INTERESTED';
    positive?: boolean;
  } = {},
) {
  const n = ++counter;
  const p = h.prisma;
  const email = `lee${n}-${ws.slice(-6)}@prospect.example`;
  const contact = await p.contact.create({
    data: {
      workspaceId: ws,
      fullName: `Lee ${n}`,
      email,
      emailNormalized: email,
      emailStatus: 'VALID',
      country: 'US',
      lawfulBasis: 'LEGITIMATE_INTEREST',
      source: 'DISCOVERY',
    },
  });
  const stage = over.stage ?? 'CONTACTED';
  // The lead belongs to the first version of the ICP.
  const lead = await p.lead.create({
    data: { workspaceId: ws, contactId: contact.id, icpId: oldIcpId, tier: 'A', stage },
  });
  const now = new Date();
  const recipient = await p.campaignRecipient.create({
    data: {
      workspaceId: ws,
      campaignId,
      leadId: lead.id,
      contactId: contact.id,
      status: 'REPLIED',
      completedAt: now,
    },
  });
  const conversation = await p.conversation.create({
    data: {
      workspaceId: ws,
      inboxConnectionId: mailboxId,
      contactId: contact.id,
      subject: `Thread ${n}`,
      isUnread: true,
    },
  });
  const message = await p.message.create({
    data: {
      workspaceId: ws,
      conversationId: conversation.id,
      inboxConnectionId: mailboxId,
      recipientId: recipient.id,
      contactId: contact.id,
      direction: 'INBOUND',
      status: 'RECEIVED',
      inboundKind: 'REPLY',
      rfcMessageId: `<${randomUUID()}@prospect.example>`,
      fromEmail: email,
      toEmails: ['sam@inbox.test'],
      subject: `Re: Thread ${n}`,
      bodyText: 'A reply',
      receivedAt: now,
    },
  });
  const at = now.toISOString();
  await p.replyClassification.create({
    data: {
      workspaceId: ws,
      messageId: message.id,
      category,
      confidence: over.confidence ?? '0.900',
      summary: 'Test summary.',
      actions:
        stage === 'CONTACTED'
          ? []
          : [
              {
                type: 'LEAD_STAGE',
                to: stage,
                leads: [{ id: lead.id, from: 'CONTACTED' }],
                at,
                by: 'SYSTEM',
                undoneAt: null,
              },
            ],
    },
  });
  if (over.positive) {
    await p.messageEvent.create({
      data: {
        workspaceId: ws,
        messageId: message.id,
        campaignId,
        recipientId: recipient.id,
        type: 'POSITIVE_REPLY',
        occurredAt: now,
        dedupeKey: `positive_${recipient.id}`,
      },
    });
  }
  const task = over.task
    ? await p.task.create({
        data: {
          workspaceId: ws,
          type: over.task,
          conversationId: conversation.id,
          messageId: message.id,
        },
      })
    : null;
  return {
    contactId: contact.id,
    leadId: lead.id,
    recipientId: recipient.id,
    conversationId: conversation.id,
    messageId: message.id,
    taskId: task?.id ?? null,
    email,
  };
}
type Reply = Awaited<ReturnType<typeof reply>>;

const override = (user: TestUser, r: Reply, category: string, workspace = ws) =>
  user.client.patch(
    path(`/conversations/${r.conversationId}/messages/${r.messageId}/classification`, workspace),
    { category },
  );
const stageOf = async (r: Reply) =>
  (await h.prisma.lead.findUniqueOrThrow({ where: { id: r.leadId } })).stage;
const positives = (r: Reply) =>
  h.prisma.messageEvent.count({ where: { recipientId: r.recipientId, type: 'POSITIVE_REPLY' } });
const suppressed = (r: Reply) =>
  h.prisma.suppression.count({ where: { workspaceId: ws, emailNormalized: r.email } });

beforeAll(async () => {
  h = await Harness.create();
  owner = await h.verifiedUser('inb-owner');
  ws = await h.createWorkspace(owner.client, 'Inbox Co');
  await h.allowSeats(ws, 10);
  member = await h.addMember(owner.client, ws, 'MEMBER', 'inb-member');
  reader = await h.addMember(owner.client, ws, 'READ_ONLY', 'inb-reader');
  outsider = await h.verifiedUser('inb-outsider');
  outsiderWs = await h.createWorkspace(outsider.client, 'Outsider Co');

  const p = h.prisma;
  profileId = (
    await p.businessProfile.create({
      data: {
        workspaceId: ws,
        name: 'Inbox Profile',
        websiteUrl: 'https://inbox.example',
        domain: `inbox-${ws.slice(-6)}.example`,
        status: 'READY',
      },
    })
  ).id;
  const old = await p.icp.create({
    data: { workspaceId: ws, businessProfileId: profileId, name: 'Leaders', status: 'ARCHIVED' },
  });
  oldIcpId = old.id;
  icpId = (
    await p.icp.create({
      data: {
        workspaceId: ws,
        businessProfileId: profileId,
        name: 'Leaders',
        status: 'ACTIVE',
        version: 2,
        lineageId: old.lineageId,
      },
    })
  ).id;
  mailboxId = (
    await p.inboxConnection.create({
      data: {
        workspaceId: ws,
        ownerUserId: member.id,
        provider: 'SMTP_IMAP',
        status: 'CONNECTED',
        emailAddress: `sam-${ws.slice(-6)}@gmail.com`,
        emailNormalized: `sam-${ws.slice(-6)}@gmail.com`,
        dailyLimit: 30,
      },
    })
  ).id;
  const created = await owner.client.post(
    path('/campaigns'),
    { name: 'Replies', businessProfileId: profileId, icpId },
    idem(),
  );
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  campaignId = CampaignSetupSchema.parse(created.body).id;
});
afterAll(async () => {
  await h?.close();
});

describe('changing a category (INB-02 AC2, INB-03 AC2)', () => {
  it('takes back the stage, the positive reply and the task, and applies the new category', async () => {
    const r = await reply('INTERESTED', {
      stage: 'INTERESTED',
      positive: true,
      task: 'RESPOND_TO_REPLY',
    });
    const res = await override(member, r, 'NOT_INTERESTED');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = ConversationDetailSchema.parse(res.body);
    const c = body.messages[0]!.classification!;
    expect(c).toMatchObject({ category: 'NOT_INTERESTED', originalCategory: 'INTERESTED' });
    expect(c.overriddenAt).not.toBeNull();
    expect(c.actions[0]).toMatchObject({ type: 'LEAD_STAGE', to: 'INTERESTED' });
    expect(c.actions[0]!.undoneAt).not.toBeNull();
    expect(c.actions[1]).toMatchObject({ to: 'NOT_INTERESTED', by: 'USER', undoneAt: null });
    expect(body.respondTaskId).toBeNull();
    expect(await stageOf(r)).toBe('NOT_INTERESTED');
    expect(await positives(r)).toBe(0);

    const audit = await h.prisma.auditLog.findFirstOrThrow({
      where: { workspaceId: ws, action: 'reply_classification.overridden', targetId: r.messageId },
    });
    expect(audit).toMatchObject({
      actorUserId: member.id,
      metadata: { from: 'INTERESTED', to: 'NOT_INTERESTED', classified: 'INTERESTED' },
    });

    // And back again: the original stage, not a trace of the change.
    expect((await override(member, r, 'NOT_NOW')).status).toBe(200);
    expect(await stageOf(r)).toBe('CONTACTED');
  });

  it('confirming the category closes the review and applies what was held back', async () => {
    const r = await reply('INTERESTED', { confidence: '0.550', task: 'REVIEW_CLASSIFICATION' });
    const before = await owner.client.get(path(`/conversations/${r.conversationId}`));
    expect(ConversationDetailSchema.parse(before.body)).toMatchObject({
      needsReview: true,
      messages: [{ classification: { needsReview: true } }],
    });
    const res = await override(owner, r, 'INTERESTED');
    expect(ConversationDetailSchema.parse(res.body)).toMatchObject({
      needsReview: false,
      messages: [{ classification: { needsReview: false, originalCategory: null } }],
    });
    expect(res.body.respondTaskId).not.toBeNull();
    expect(await stageOf(r)).toBe('INTERESTED');
    expect(await positives(r)).toBe(1);
    // The person is in the inbox already: no email.
    const task = await h.prisma.task.findUniqueOrThrow({
      where: { id: res.body.respondTaskId as string },
    });
    expect(task.notifyRequestedAt).toBeNull();
  });

  it('an unsubscribe is never taken back', async () => {
    const r = await reply('OTHER');
    const res = await override(owner, r, 'UNSUBSCRIBE');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await suppressed(r)).toBe(1);
    await override(owner, r, 'INTERESTED');
    expect(await suppressed(r)).toBe(1);
  });

  it('is refused for Read-only people, other workspaces, other threads and unknown values', async () => {
    const r = await reply('INTERESTED', { stage: 'INTERESTED' });
    const other = await reply('OTHER');
    expect((await override(reader, r, 'OTHER')).status).toBe(403);
    expect((await override(outsider, r, 'OTHER')).status).toBe(404);
    expect((await override(outsider, r, 'OTHER', outsiderWs)).status).toBe(404);
    const mixed = await override(owner, { ...r, conversationId: other.conversationId }, 'OTHER');
    expect(mixed.status).toBe(404);
    expect((await override(owner, r, 'SPAM')).status).toBe(400);
    expect(await stageOf(r)).toBe('INTERESTED');
  });
});

describe('inbox tasks and filters', () => {
  it('marks a task done once, and only inside its workspace', async () => {
    const r = await reply('QUESTION', { task: 'RESPOND_TO_REPLY' });
    const url = `/tasks/${r.taskId}`;
    const body = { status: 'DONE' };
    expect((await reader.client.patch(path(url), body)).status).toBe(403);
    expect((await outsider.client.patch(path(url, outsiderWs), body)).status).toBe(404);
    expect((await member.client.patch(path(url), { status: 'OPEN' })).status).toBe(400);
    const done = await member.client.patch(path(url), body);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const task = TaskSchema.parse(done.body);
    expect(task.status).toBe('DONE');
    // Closing it again changes nothing.
    const again = await owner.client.patch(path(url), { status: 'DISMISSED' });
    expect(TaskSchema.parse(again.body)).toEqual(task);
  });

  it('filters by needs reply, needs review and interested (a person’s choice wins)', async () => {
    const ids = async (filter: string, user = owner, workspace = ws) => {
      const res = await user.client.get(
        path(`/conversations?filter=${filter}&limit=100`, workspace),
      );
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return (res.body as { data: ConversationItem[] }).data.map((c) => c.id);
    };
    const question = await reply('QUESTION', { task: 'RESPOND_TO_REPLY' });
    const unsure = await reply('OTHER', { task: 'REVIEW_CLASSIFICATION' });
    const corrected = await reply('INTERESTED');
    await override(owner, corrected, 'NOT_NOW');
    const positive = await reply('MEETING_REQUEST');

    expect(await ids('needs_reply')).toContain(question.conversationId);
    expect(await ids('needs_reply')).not.toContain(unsure.conversationId);
    expect(await ids('needs_review')).toContain(unsure.conversationId);
    expect(await ids('needs_review')).not.toContain(question.conversationId);
    expect(await ids('interested')).toContain(positive.conversationId);
    expect(await ids('interested')).not.toContain(corrected.conversationId);
    for (const f of ['needs_reply', 'needs_review', 'interested'])
      expect(await ids(f, outsider, outsiderWs)).toEqual([]);
  });
});

describe('someone who said no (owner decision 2026-12-29)', () => {
  it('cannot be enrolled for a newer version of the ICP until the lead is requalified', async () => {
    const r = await reply('OTHER');
    const created = await owner.client.post(
      path('/campaigns'),
      { name: 'Second try', businessProfileId: profileId, icpId },
      idem(),
    );
    const id = CampaignSetupSchema.parse(created.body).id;
    const preview = async () =>
      (
        await owner.client.post(path(`/campaigns/${id}/enrollments/preview`), {
          source: { kind: 'contacts', contactIds: [r.contactId] },
        })
      ).body as { eligible: number; skipped: Record<string, number> };
    expect((await preview()).skipped).not.toHaveProperty('NOT_INTERESTED');

    await override(member, r, 'NOT_INTERESTED');
    expect(await preview()).toMatchObject({ eligible: 0, skipped: { NOT_INTERESTED: 1 } });

    const back = await member.client.post(path(`/leads/${r.leadId}/requalify`), {});
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(await stageOf(r)).toBe('CONTACTED');
    expect((await preview()).skipped).not.toHaveProperty('NOT_INTERESTED');
  });
});

describe('the "reply to answer" email (INB-03)', () => {
  it('links to the conversation and never quotes the reply or the person', async () => {
    const r = await reply('MEETING_REQUEST', { task: 'RESPOND_TO_REPLY' });
    const send = () =>
      h.app
        .get(NotificationDispatcher)
        .email(
          'reply.needs_response',
          { type: 'user', id: member.id },
          { workspaceId: ws, taskId: r.taskId! },
        );
    await send();
    const email = await h.lastEmail(member.email, 'reply.needs_response');
    expect(email).toBeDefined();
    expect(email!.subject).toContain('Meeting request');
    expect(email!.text).toContain(`/inbox?c=${r.conversationId}`);
    for (const secret of [r.email, 'A reply', 'Lee ', 'Test summary'])
      expect(email!.text).not.toContain(secret);

    // Answered in the meantime: no email.
    const before = h.emailsFor(member.email, 'reply.needs_response').length;
    await member.client.patch(path(`/tasks/${r.taskId}`), { status: 'DONE' });
    await send();
    await h.drainNotifications();
    expect(h.emailsFor(member.email, 'reply.needs_response')).toHaveLength(before);
  });
});
