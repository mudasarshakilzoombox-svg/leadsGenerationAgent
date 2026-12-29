/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD INB-02 AC1/AC2 and INB-03 AC2 at the HTTP level (P4.1, ADR-0065): people confirm or change
// a category, what is taken back and what never is, inbox tasks, the filters, roles, cross-tenant
// 404s, the block on enrolling someone who said no (across ICP versions) and the reply email.
import { randomBytes, randomUUID } from 'node:crypto';
import {
  BookingLinksSchema,
  CampaignSetupSchema,
  ConversationDetailSchema,
  type ConversationItem,
  PendingReplySchema,
  type ReplyCategory,
  SuggestionStateSchema,
  TaskSchema,
} from '@lga/contracts';
import { NotificationDispatcher, suppressionEmailHash } from '@lga/core';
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

const detail = async (user: TestUser, r: Reply, query = '') => {
  const res = await user.client.get(path(`/conversations/${r.conversationId}${query}`));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return ConversationDetailSchema.parse(res.body);
};
const list = async (query: string, user = owner) => {
  const res = await user.client.get(path(`/conversations?limit=100&${query}`));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return (res.body as { data: ConversationItem[] }).data.map((c) => c.id);
};
const send = (user: TestUser, r: Reply, bodyText: string, headers = idem(), workspace = ws) =>
  user.client.post(
    path(`/conversations/${r.conversationId}/replies`, workspace),
    { messageId: r.messageId, bodyText },
    headers,
  );
const suggest = (user: TestUser, r: Reply, over: Record<string, unknown> = {}, workspace = ws) =>
  user.client.post(
    path(`/conversations/${r.conversationId}/suggestion`, workspace),
    { messageId: r.messageId, again: false, ...over },
    idem(),
  );
const patch = (user: TestUser, r: Reply, body: Record<string, unknown>, workspace = ws) =>
  user.client.patch(path(`/conversations/${r.conversationId}`, workspace), body);

describe('answering a reply (INB-04, ADR-0066)', () => {
  it('stores one reply per request, shows it as being sent, and writes an audit row', async () => {
    const r = await reply('INTERESTED', { task: 'RESPOND_TO_REPLY' });
    const before = await detail(member, r);
    expect(before).toMatchObject({
      replyBlock: null,
      replyTo: { messageId: r.messageId, email: r.email },
      autoSuggest: true,
      context: { campaign: { id: campaignId }, recipientStatus: 'REPLIED', tier: 'A' },
    });
    const headers = idem();
    const res = await send(member, r, 'Happy to talk.', headers);
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const pending = PendingReplySchema.parse(res.body);
    expect(pending).toMatchObject({ status: 'QUEUED', bodyText: 'Happy to talk.' });
    // The same request again (a lost answer): the same reply, not a second email.
    const again = await send(member, r, 'Happy to talk.', headers);
    expect((again.body as { id: string }).id).toBe(pending.id);
    expect(
      await h.prisma.conversationReply.count({ where: { answeredMessageId: r.messageId } }),
    ).toBe(1);
    // A second click while the first is on its way.
    expect((await send(owner, r, 'Also me.')).status).toBe(409);
    const after = await detail(owner, r);
    expect(after.pendingReplies).toMatchObject([{ id: pending.id, status: 'QUEUED' }]);
    expect(after.autoSuggest).toBe(false);
    const audit = await h.prisma.auditLog.findFirstOrThrow({
      where: { workspaceId: ws, action: 'conversation.replied', targetId: r.conversationId },
    });
    expect(JSON.stringify(audit.metadata)).not.toContain('Happy');
  });

  it('says why a reply cannot be sent, before and after the click', async () => {
    const gone = await reply('INTERESTED');
    await h.prisma.suppression.create({
      data: {
        workspaceId: ws,
        emailNormalized: gone.email,
        emailHash: suppressionEmailHash(gone.email, h.env.EMAIL_HASH_PEPPER),
        reason: 'MANUAL',
      },
    });
    expect(await detail(member, gone)).toMatchObject({
      replyBlock: 'SUPPRESSED',
      autoSuggest: false,
    });
    const refused = await send(member, gone, 'Hello');
    expect(refused.status).toBe(409);
    expect(refused.body.reason).toBe('SUPPRESSED');

    const r = await reply('INTERESTED');
    const box = (status: 'DISCONNECTED' | 'CONNECTED') =>
      h.prisma.inboxConnection.update({ where: { id: mailboxId }, data: { status } });
    await box('DISCONNECTED');
    try {
      expect((await detail(member, r)).replyBlock).toBe('MAILBOX_NOT_CONNECTED');
      expect((await send(member, r, 'Hello')).body.reason).toBe('MAILBOX_NOT_CONNECTED');
    } finally {
      await box('CONNECTED');
    }
    expect(
      await h.prisma.conversationReply.count({ where: { answeredMessageId: r.messageId } }),
    ).toBe(0);
  });

  it('refuses an empty or missing key, an empty text and a message of another thread', async () => {
    const r = await reply('INTERESTED');
    const other = await reply('INTERESTED');
    expect((await send(member, r, '   ')).status).toBe(400);
    expect((await send(member, r, 'Hi', {} as never)).status).toBe(400);
    expect((await send(member, { ...r, messageId: other.messageId }, 'Hi')).status).toBe(404);
  });
});

describe('suggested replies (INB-05)', () => {
  it('asks once per message on opening; "Write another" is a new version', async () => {
    const r = await reply('QUESTION');
    const first = await suggest(member, r);
    expect(first.status, JSON.stringify(first.body)).toBe(202);
    const s = SuggestionStateSchema.parse(first.body).suggestion!;
    expect(s).toMatchObject({ version: 1, status: 'PENDING', messageId: r.messageId });
    expect(SuggestionStateSchema.parse((await suggest(owner, r)).body).suggestion!.id).toBe(s.id);
    expect((await suggest(owner, r, { again: true })).status).toBe(409);

    await h.prisma.replySuggestion.update({
      where: { id: s.id },
      data: { status: 'READY', bodyText: 'Hi Lee' },
    });
    const read = await reader.client.get(path(`/conversations/${r.conversationId}/suggestion`));
    expect(read.body).toMatchObject({ suggestion: { status: 'READY', bodyText: 'Hi Lee' } });
    const next = await suggest(owner, r, { again: true, instruction: 'Shorter' });
    expect(next.body).toMatchObject({ suggestion: { version: 2, status: 'PENDING' } });
  });

  it('is never automatic for other categories, but a person may ask', async () => {
    const r = await reply('NOT_NOW');
    expect((await suggest(member, r)).body).toEqual({ suggestion: null });
    expect((await suggest(member, r, { again: true })).body).toMatchObject({
      suggestion: { version: 1 },
    });
  });
});

describe('the state of a conversation (INB-01, INB-04 AC3)', () => {
  it('done leaves the list and closes the task; reopening brings both back', async () => {
    const r = await reply('INTERESTED', { task: 'RESPOND_TO_REPLY' });
    expect(await list('filter=needs_attention')).toContain(r.conversationId);
    expect((await patch(member, r, { status: 'CLOSED' })).status).toBe(200);
    expect(await list('filter=needs_attention')).not.toContain(r.conversationId);
    expect(await list('filter=done')).toContain(r.conversationId);
    expect((await detail(member, r)).respondTaskId).toBeNull();
    expect((await patch(member, r, { status: 'OPEN' })).status).toBe(200);
    expect(await list('filter=needs_attention')).toContain(r.conversationId);
    expect((await detail(member, r)).respondTaskId).toBe(r.taskId);
  });

  it('snooze hides it until the time comes, without a job', async () => {
    const r = await reply('INTERESTED', { task: 'RESPOND_TO_REPLY' });
    const until = new Date(Date.now() + 3 * 3_600_000).toISOString();
    expect((await patch(member, r, { snoozedUntil: until })).status).toBe(200);
    expect(await list('filter=needs_attention')).not.toContain(r.conversationId);
    expect(await list('filter=snoozed')).toContain(r.conversationId);
    await h.prisma.conversation.update({
      where: { id: r.conversationId },
      data: { snoozedUntil: new Date(Date.now() - 1000) },
    });
    expect(await list('filter=needs_attention')).toContain(r.conversationId);
    expect(await list('filter=snoozed')).not.toContain(r.conversationId);
    for (const days of [-1, 400]) {
      const snoozedUntil = new Date(Date.now() + days * 86_400_000).toISOString();
      expect((await patch(member, r, { snoozedUntil })).status).toBe(400);
    }
  });

  it('counts unread conversations and filters by category, mailbox, campaign, project', async () => {
    const r = await reply('QUESTION');
    const unread = async () =>
      ((await member.client.get(path('/conversations/unread-count'))).body as { unread: number })
        .unread;
    const before = await unread();
    await patch(member, r, { isUnread: false });
    expect(await unread()).toBe(before - 1);
    expect(await list('filter=unread')).not.toContain(r.conversationId);
    await patch(member, r, { isUnread: true });
    expect(await unread()).toBe(before);

    const good = [
      'category=QUESTION',
      `mailbox=${mailboxId}`,
      `campaign=${campaignId}`,
      `project=${profileId}`,
      'assignee=none',
    ];
    expect(await list(good.join('&'))).toContain(r.conversationId);
    const none = randomUUID();
    for (const q of ['category=INTERESTED', `mailbox=${none}`, 'assignee=me'])
      expect(await list(q), q).not.toContain(r.conversationId);
  });

  it('assigns the conversation with its tasks; a removed member keeps nothing', async () => {
    const leaving = await h.addMember(owner.client, ws, 'MEMBER', 'inb-leaving');
    const r = await reply('INTERESTED', { task: 'RESPOND_TO_REPLY' });
    const assign = (user: TestUser, userId: string | null, workspace = ws) =>
      user.client.put(path(`/conversations/${r.conversationId}/assignee`, workspace), { userId });
    const taskOf = () => h.prisma.task.findUniqueOrThrow({ where: { id: r.taskId! } });

    expect((await assign(owner, leaving.id)).body).toMatchObject({
      assignee: { userId: leaving.id },
    });
    expect((await taskOf()).assigneeUserId).toBe(leaving.id);
    expect(await list('assignee=me', leaving)).toEqual([r.conversationId]);
    expect((await assign(owner, reader.id)).status).toBe(422);
    expect((await assign(owner, outsider.id)).status).toBe(422);
    expect((await assign(reader, reader.id)).status).toBe(403);
    expect((await assign(outsider, outsider.id, outsiderWs)).status).toBe(404);

    const membership = await h.prisma.workspaceMember.findFirstOrThrow({
      where: { workspaceId: ws, userId: leaving.id },
    });
    const removed = await owner.client.delete(path(`/members/${membership.id}`));
    expect(removed.status, JSON.stringify(removed.body)).toBeLessThan(300);
    expect((await detail(owner, r)).assignee).toBeNull();
    expect((await taskOf()).assigneeUserId).toBeNull();
  });

  it('keeps images away until the reader asks for them', async () => {
    const r = await reply('QUESTION');
    await h.prisma.message.update({
      where: { id: r.messageId },
      data: { bodyHtmlSanitized: '<p>Hi</p><img data-lga-src="https://img.example/a.png">' },
    });
    const hidden = (await detail(member, r)).messages[0]!;
    expect(hidden.hasHiddenImages).toBe(true);
    expect(hidden.bodyHtml).not.toMatch(/\ssrc=/);
    const shown = (await detail(member, r, '?images=1')).messages[0]!;
    expect(shown.bodyHtml).toContain('src="https://img.example/a.png"');
  });
});

describe('the booking link (MTG-01)', () => {
  it('each person has their own next to the one of the workspace', async () => {
    const put = (user: TestUser, url: string | null) =>
      user.client.put(path('/booking-link'), { url });
    const mine = await put(member, 'https://cal.example/member');
    expect(mine.status, JSON.stringify(mine.body)).toBe(200);
    expect(BookingLinksSchema.parse(mine.body).personal).toBe('https://cal.example/member');
    const theirs = await owner.client.get(path('/booking-link'));
    expect(BookingLinksSchema.parse(theirs.body)).toEqual({ personal: null, workspace: null });
    for (const url of ['http://cal.example/x', 'javascript:alert(1)', 'https://u:p@cal.example/x'])
      expect((await put(member, url)).status, url).toBe(400);
    expect(BookingLinksSchema.parse((await put(member, null)).body).personal).toBeNull();
    expect((await outsider.client.get(path('/booking-link'))).status).toBe(404);
    expect((await put(outsider, null)).status).toBe(404);
  });
});

describe('who may do what in the inbox', () => {
  it('Read-only people read; nobody reaches a conversation of another workspace', async () => {
    const r = await reply('INTERESTED');
    expect((await detail(reader, r)).id).toBe(r.conversationId);
    expect((await send(reader, r, 'Hi')).status).toBe(403);
    expect((await suggest(reader, r)).status).toBe(403);
    expect((await patch(reader, r, { isUnread: false })).status).toBe(403);

    const at = `/conversations/${r.conversationId}`;
    for (const workspace of [ws, outsiderWs]) {
      const statuses = [
        (await outsider.client.get(path(at, workspace))).status,
        (await outsider.client.get(path(`${at}/suggestion`, workspace))).status,
        (await send(outsider, r, 'Hi', idem(), workspace)).status,
        (await suggest(outsider, r, { again: true }, workspace)).status,
        (await patch(outsider, r, { isUnread: false }, workspace)).status,
      ];
      expect(statuses, workspace).toEqual([404, 404, 404, 404, 404]);
    }
    expect((await outsider.client.get(path('/conversations/unread-count'))).status).toBe(404);
    expect(
      (await outsider.client.get(path('/conversations/unread-count', outsiderWs))).body,
    ).toEqual({ unread: 0 });
    expect(
      await h.prisma.conversationReply.count({ where: { answeredMessageId: r.messageId } }),
    ).toBe(0);
  });
});
