// PRD MTG-02 at the HTTP level (P4.3, ADR-0067): logging a meeting stops every live sequence of
// the person, moves the chosen lead, counts once and closes the task; cancel takes back the stage
// but restarts nothing; roles, If-Match, retries and cross-tenant 404s.
import { randomBytes } from 'node:crypto';
import { CampaignSetupSchema, MeetingFormSchema, MeetingItemSchema } from '@lga/contracts';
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
let icpIds: string[];
let campaignIds: string[];
let mailboxId: string;
let counter = 0;

const path = (p = '', workspace = ws) => `/workspaces/${workspace}${p}`;
const idem = () => ({ 'Idempotency-Key': `mtg-${randomBytes(8).toString('hex')}` });
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const when = { date: inDays(3), time: '15:00', timezone: 'Europe/Berlin' };

/** A person with a lead per ICP, live in the first campaign and done with the second. */
async function person(stage: 'CONTACTED' | 'DISQUALIFIED' = 'CONTACTED') {
  const n = ++counter;
  const p = h.prisma;
  const email = `lee${n}-${ws.slice(-6)}@prospect.example`;
  const contact = await p.contact.create({
    data: {
      workspaceId: ws,
      fullName: `Lee ${n}`,
      email,
      emailNormalized: email,
      lawfulBasis: 'LEGITIMATE_INTEREST',
      source: 'DISCOVERY',
    },
  });
  const conversation = await p.conversation.create({
    data: { workspaceId: ws, inboxConnectionId: mailboxId, contactId: contact.id, subject: 'Hi' },
  });
  const leads: string[] = [];
  const recipients: string[] = [];
  for (const [i, icpId] of icpIds.entries()) {
    const lead = await p.lead.create({
      data: { workspaceId: ws, contactId: contact.id, icpId, stage },
    });
    const recipient = await p.campaignRecipient.create({
      data: {
        workspaceId: ws,
        campaignId: campaignIds[i]!,
        leadId: lead.id,
        contactId: contact.id,
        conversationId: i === 0 ? conversation.id : null,
        // One live sequence per person (campaign_recipients_one_live_key).
        status: i === 0 ? 'ACTIVE' : 'COMPLETED',
        nextActionAt: i === 0 ? new Date() : null,
      },
    });
    leads.push(lead.id);
    recipients.push(recipient.id);
  }
  const message = await p.message.create({
    data: {
      workspaceId: ws,
      conversationId: conversation.id,
      inboxConnectionId: mailboxId,
      recipientId: recipients[0]!,
      contactId: contact.id,
      direction: 'INBOUND',
      status: 'RECEIVED',
      inboundKind: 'REPLY',
      rfcMessageId: `<${randomBytes(8).toString('hex')}@prospect.example>`,
      fromEmail: email,
      toEmails: ['sam@inbox.test'],
      bodyText: 'Tuesday works.',
      receivedAt: new Date(),
    },
  });
  const task = await p.task.create({
    data: {
      workspaceId: ws,
      type: 'RESPOND_TO_REPLY',
      conversationId: conversation.id,
      messageId: message.id,
    },
  });
  return {
    email,
    contactId: contact.id,
    conversationId: conversation.id,
    leads,
    recipients,
    taskId: task.id,
  };
}
type Person = Awaited<ReturnType<typeof person>>;

const log = async (user: TestUser, body: object, headers = idem()) =>
  user.client.post(path('/meetings'), { ...when, ...body }, headers);
const logged = async (body: object) => {
  const res = await log(member, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return MeetingItemSchema.parse(res.body);
};
const stages = async (s: Person) =>
  Promise.all(
    s.leads.map(async (id) => (await h.prisma.lead.findUniqueOrThrow({ where: { id } })).stage),
  );
const statuses = async (s: Person) =>
  Promise.all(
    s.recipients.map(async (id) => {
      const r = await h.prisma.campaignRecipient.findUniqueOrThrow({ where: { id } });
      return `${r.status}:${r.stopReason ?? ''}`;
    }),
  );
const events = (meetingId: string) =>
  h.prisma.messageEvent.findMany({ where: { dedupeKey: `meeting_${meetingId}` } });
const cancel = (id: string, version: number) =>
  member.client.post(path(`/meetings/${id}/cancel`), {}, { 'If-Match': `W/"${version}"` });

beforeAll(async () => {
  h = await Harness.create();
  owner = await h.verifiedUser('mtg-owner');
  ws = await h.createWorkspace(owner.client, 'Meetings Co');
  await h.allowSeats(ws, 10);
  member = await h.addMember(owner.client, ws, 'MEMBER', 'mtg-member');
  reader = await h.addMember(owner.client, ws, 'READ_ONLY', 'mtg-reader');
  outsider = await h.verifiedUser('mtg-outsider');
  outsiderWs = await h.createWorkspace(outsider.client, 'Outsider Co');
  const p = h.prisma;
  profileId = (
    await p.businessProfile.create({
      data: {
        workspaceId: ws,
        name: 'Profile',
        websiteUrl: 'https://mtg.example',
        domain: `mtg-${ws.slice(-6)}.example`,
        status: 'READY',
      },
    })
  ).id;
  icpIds = [];
  campaignIds = [];
  for (const name of ['Leaders', 'Builders']) {
    const icp = await p.icp.create({
      data: { workspaceId: ws, businessProfileId: profileId, name, status: 'ACTIVE' },
    });
    icpIds.push(icp.id);
    const res = await owner.client.post(
      path('/campaigns'),
      { name: `To ${name}`, businessProfileId: profileId, icpId: icp.id },
      idem(),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    campaignIds.push(CampaignSetupSchema.parse(res.body).id);
  }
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
});
afterAll(async () => {
  await h?.close();
});

describe('logging a meeting', () => {
  it('shows what will happen, then stops the sequence and moves only the chosen lead', async () => {
    const s = await person();
    const form = MeetingFormSchema.parse(
      (await member.client.get(path(`/meetings/form?conversationId=${s.conversationId}`))).body,
    );
    expect(form.defaultLeadId).toBe(s.leads[0]);
    expect(form.sequences.map((q) => q.name).sort()).toEqual(['To Leaders']);
    expect(form.hosts.map((x) => x.userId)).toContain(member.id);

    const m = await logged({ conversationId: s.conversationId, notes: 'Demo' });
    expect(m).toMatchObject({
      status: 'BOOKED',
      hostUserId: member.id,
      notes: 'Demo',
      contact: { id: s.contactId },
      campaign: { id: campaignIds[0] },
      rowVersion: 1,
    });
    expect(new Date(m.endsAt).getTime() - new Date(m.startsAt).getTime()).toBe(30 * 60_000);
    expect(await statuses(s)).toEqual(['STOPPED:meeting_booked', 'COMPLETED:']);
    expect(await stages(s)).toEqual(['MEETING_BOOKED', 'CONTACTED']);
    expect(await events(m.id)).toMatchObject([
      { type: 'MEETING_BOOKED', campaignId: campaignIds[0], recipientId: s.recipients[0] },
    ]);
    expect(await h.prisma.task.findUniqueOrThrow({ where: { id: s.taskId } })).toMatchObject({
      status: 'DONE',
      completedByUserId: member.id,
    });
    const audit = await h.prisma.auditLog.findFirstOrThrow({
      where: { workspaceId: ws, action: 'meeting.created', targetId: m.id },
    });
    expect(audit.metadata).toMatchObject({ stoppedSequences: 1 });
    expect(JSON.stringify(audit.metadata)).not.toContain('Demo');

    const list = (await reader.client.get(path('/meetings'))).body as { data: { id: string }[] };
    expect(list.data.map((x) => x.id)).toContain(m.id);
  });

  it('makes one meeting when the same request comes twice', async () => {
    const s = await person();
    const headers = idem();
    const [a, b] = [
      await log(member, { contactId: s.contactId }, headers),
      await log(member, { contactId: s.contactId }, headers),
    ];
    expect((b.body as { id: string }).id).toBe((a.body as { id: string }).id);
    expect(await h.prisma.meeting.count({ where: { contactId: s.contactId } })).toBe(1);
  });

  it('waits for a send that is being claimed, then stops the lead', async () => {
    const s = await person();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const claim = h.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM campaign_recipients WHERE id = ${s.recipients[0]}::uuid FOR UPDATE`;
        await held;
      },
      { timeout: 20_000 },
    );
    const request = log(member, { contactId: s.contactId });
    const first = await Promise.race([
      request.then(() => 'logged'),
      new Promise((r) => setTimeout(() => r('waiting'), 700)),
    ]);
    expect(first).toBe('waiting');
    release();
    await claim;
    expect((await request).status).toBe(201);
    expect((await statuses(s))[0]).toBe('STOPPED:meeting_booked');
  });

  it('explains what is wrong with the time, the lead and the host', async () => {
    const s = await person('DISQUALIFIED');
    const contactId = s.contactId;
    const pointer = (res: { body: unknown }) =>
      (res.body as { errors?: { pointer: string }[] }).errors?.[0]?.pointer;
    const year = new Date().getUTCFullYear() + 1;
    // Last Sunday of March: 02:30 does not exist in Berlin.
    const march = new Date(Date.UTC(year, 2, 31));
    march.setUTCDate(31 - march.getUTCDay());
    const gap = await log(member, {
      contactId,
      leadId: null,
      date: march.toISOString().slice(0, 10),
      time: '02:30',
    });
    expect([gap.status, pointer(gap)]).toEqual([400, '/time']);
    const lead = await log(member, { contactId, leadId: s.leads[0] });
    expect([lead.status, pointer(lead)]).toEqual([422, '/leadId']);
    const host = await log(member, { contactId, leadId: null, hostUserId: outsider.id });
    expect([host.status, pointer(host)]).toEqual([400, '/hostUserId']);
    // Nothing happened, and without a lead it works.
    expect(await statuses(s)).toEqual(['ACTIVE:', 'COMPLETED:']);
    await logged({ contactId });
    expect(await stages(s)).toEqual(['DISQUALIFIED', 'DISQUALIFIED']);
  });
});

describe('changing a meeting', () => {
  it('reschedules on the clock of the meeting and refuses an old version', async () => {
    const s = await person();
    const m = await logged({ contactId: s.contactId });
    const patch = (body: object, version: number) =>
      member.client.patch(path(`/meetings/${m.id}`), body, { 'If-Match': `W/"${version}"` });
    const moved = MeetingItemSchema.parse((await patch({ time: '16:30' }, 1)).body);
    expect(moved.status).toBe('RESCHEDULED');
    expect(new Date(moved.startsAt).getTime() - new Date(m.startsAt).getTime()).toBe(90 * 60_000);
    expect((await patch({ notes: 'x' }, 1)).status).toBe(412);
    expect((await patch({ notes: 'x' }, 2)).status).toBe(200);
    expect((await member.client.patch(path(`/meetings/${m.id}`), { notes: 'y' })).status).toBe(428);
  });

  it('cancel gives the stage back, drops the count and restarts nothing', async () => {
    const s = await person();
    const m = await logged({ contactId: s.contactId, leadId: s.leads[0] });
    expect((await cancel(m.id, 1)).status).toBe(200);
    expect(await stages(s)).toEqual(['CONTACTED', 'CONTACTED']);
    expect(await events(m.id)).toHaveLength(0);
    expect(await statuses(s)).toEqual(['STOPPED:meeting_booked', 'COMPLETED:']);
    expect((await cancel(m.id, 2)).status).toBe(409);
    const past = (await member.client.get(path('/meetings?when=past'))).body as {
      data: { id: string }[];
    };
    expect(past.data.map((x) => x.id)).toContain(m.id);
  });

  it('keeps the stage while another meeting is on, in either order of canceling', async () => {
    const s = await person();
    const a = await logged({ contactId: s.contactId, leadId: s.leads[0] });
    const b = await logged({ contactId: s.contactId, leadId: s.leads[0] });
    await cancel(a.id, 1);
    expect((await stages(s))[0]).toBe('MEETING_BOOKED');
    await cancel(b.id, 1);
    expect((await stages(s))[0]).toBe('CONTACTED');
  });

  it('keeps a stage someone chose since', async () => {
    const s = await person();
    const m = await logged({ contactId: s.contactId, leadId: s.leads[0] });
    await h.prisma.lead.update({ where: { id: s.leads[0]! }, data: { stage: 'WON' } });
    await cancel(m.id, 1);
    expect((await stages(s))[0]).toBe('WON');
  });
});

describe('access', () => {
  it('read-only members see meetings but cannot change them', async () => {
    const s = await person();
    expect((await log(reader, { contactId: s.contactId })).status).toBe(403);
    const m = await logged({ contactId: s.contactId });
    const match = { 'If-Match': 'W/"1"' };
    expect(
      (await reader.client.patch(path(`/meetings/${m.id}`), { notes: 'x' }, match)).status,
    ).toBe(403);
    expect((await reader.client.post(path(`/meetings/${m.id}/cancel`), {}, match)).status).toBe(
      403,
    );
  });

  it('another workspace gets 404s and changes nothing', async () => {
    const s = await person();
    const m = await logged({ contactId: s.contactId });
    const match = { 'If-Match': 'W/"1"' };
    const o = outsider.client;
    const body = { ...when, contactId: s.contactId };
    const calls = [
      o.get(path('/meetings')),
      o.get(path(`/meetings/form?contactId=${s.contactId}`)),
      o.get(path(`/meetings/form?contactId=${s.contactId}`, outsiderWs)),
      o.get(path(`/meetings/form?conversationId=${s.conversationId}`, outsiderWs)),
      o.post(path('/meetings'), body, idem()),
      o.post(path('/meetings', outsiderWs), body, idem()),
      o.patch(path(`/meetings/${m.id}`, outsiderWs), { notes: 'x' }, match),
      o.post(path(`/meetings/${m.id}/cancel`, outsiderWs), {}, match),
    ];
    for (const res of await Promise.all(calls)) expect(res.status).toBe(404);
    expect(await h.prisma.meeting.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({
      status: 'BOOKED',
      rowVersion: 1,
    });
  });
});
