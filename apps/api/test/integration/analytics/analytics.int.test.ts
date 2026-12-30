// Reports and CSV exports over HTTP (PRD ANA-01 to ANA-04, ANA-08; ADR-0068): figures, the 60 s
// cache, every role, export guards, streaming over several pages and cross-tenant isolation.
// Exactness against raw events is proven in packages/core/test/integration/analytics.int.test.ts.
import {
  AnalyticsSchema,
  CampaignReportSchema,
  DeliverabilitySchema,
  OverviewSchema,
  UsageSchema,
} from '@lga/contracts';
import { AnalyticsRollup } from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let ws: string;
let outsiderWs: string;
let campaignId: string;
let stepIds: string[];
let mailboxId: string;
let taskId: string;

const LEADS = 1_100; // more than one export page
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const path = (p: string) => `/workspaces/${ws}/${p}`;

async function seed(): Promise<void> {
  const p = h.prisma;
  const workspaceId = ws;
  const profile = await p.businessProfile.create({
    data: {
      workspaceId,
      name: 'Report Profile',
      websiteUrl: 'https://report.test',
      domain: `report-${ws.slice(-6)}.test`,
      status: 'READY',
    },
  });
  const icp = await p.icp.create({
    data: { workspaceId, businessProfileId: profile.id, name: 'Report ICP', status: 'ACTIVE' },
  });
  const contacts = await p.contact.createManyAndReturn({
    data: Array.from({ length: LEADS }, (_, i) => ({
      workspaceId,
      fullName: i === 0 ? '=1+1' : `Person ${i}`,
      email: `person${i}@report.example`,
      emailNormalized: `person${i}@report.example`,
      lawfulBasis: 'LEGITIMATE_INTEREST' as const,
      source: 'IMPORT' as const,
    })),
    select: { id: true, emailNormalized: true },
  });
  const first = contacts.find((c) => c.emailNormalized === 'person0@report.example')!;
  const second = contacts.find((c) => c.emailNormalized === 'person1@report.example')!;
  const leads = await p.lead.createManyAndReturn({
    data: contacts.map((c) => ({
      workspaceId,
      contactId: c.id,
      icpId: icp.id,
      tier: 'A' as const,
    })),
    select: { id: true, contactId: true },
  });
  const leadOf = (id: string) => leads.find((l) => l.contactId === id)!.id;

  const connection = await p.providerConnection.create({
    data: {
      workspaceId,
      provider: 'smtp',
      category: 'MAILBOX',
      credentialsEncrypted: Buffer.from('SECRET-CIPHERTEXT'),
    },
  });
  const domain = await p.sendingDomain.create({
    data: { workspaceId, domain: `send-${ws.slice(-6)}.test`, spfStatus: 'PASS' },
  });
  const mailbox = await p.inboxConnection.create({
    data: {
      workspaceId,
      providerConnectionId: connection.id,
      sendingDomainId: domain.id,
      provider: 'SMTP_IMAP',
      emailAddress: `sender@send-${ws.slice(-6)}.test`,
      emailNormalized: `sender@send-${ws.slice(-6)}.test`,
    },
  });
  mailboxId = mailbox.id;
  const campaign = await p.campaign.create({
    data: {
      workspaceId,
      businessProfileId: profile.id,
      icpId: icp.id,
      name: '+Report Campaign',
      status: 'ACTIVE',
    },
  });
  campaignId = campaign.id;
  const steps = [];
  for (const [i, intent] of (['INTRO', 'FOLLOW_UP'] as const).entries()) {
    steps.push(
      await p.campaignStep.create({
        data: { workspaceId, campaignId, stepOrder: i + 1, intent, delayDays: i * 3 },
      }),
    );
  }
  stepIds = steps.map((s) => s.id);
  await p.campaignMailbox.create({
    data: { workspaceId, campaignId, inboxConnectionId: mailbox.id },
  });
  const conversation = await p.conversation.create({
    data: {
      workspaceId,
      inboxConnectionId: mailbox.id,
      contactId: first.id,
      subject: 'Report',
      isUnread: true,
      lastMessageAt: ago(1),
    },
  });
  const recipients: Array<{ id: string }> = [];
  for (const c of [first, second]) {
    recipients.push(
      await p.campaignRecipient.create({
        data: {
          workspaceId,
          campaignId,
          leadId: leadOf(c.id),
          contactId: c.id,
          inboxConnectionId: mailbox.id,
          status: 'ACTIVE',
        },
      }),
    );
  }
  const message = (n: string, direction: 'INBOUND' | 'OUTBOUND') =>
    p.message.create({
      data: {
        workspaceId,
        conversationId: conversation.id,
        inboxConnectionId: mailbox.id,
        recipientId: recipients[0]!.id,
        direction,
        status: direction === 'INBOUND' ? 'RECEIVED' : 'FAILED',
        rfcMessageId: `<${n}-${ws}@t>`,
        fromEmail: 'a@report.example',
        toEmails: ['b@report.example'],
        bodyText: 'x',
      },
    });
  const refused = await message('refused', 'OUTBOUND');
  const reply = await message('reply', 'INBOUND');
  const task = await p.task.create({
    data: {
      workspaceId,
      type: 'RESPOND_TO_REPLY',
      conversationId: conversation.id,
      messageId: reply.id,
    },
  });
  taskId = task.id;

  let n = 0;
  const event = (
    type: 'SENT' | 'FAILED' | 'BOUNCED' | 'REPLIED' | 'POSITIVE_REPLY' | 'MEETING_BOOKED',
    recipient: number,
    step: number,
    days: number,
    extra: {
      dedupeKey?: string;
      messageId?: string;
      metadata?: { bounceType: 'HARD' | 'SOFT' };
    } = {},
  ) => ({
    workspaceId,
    campaignId,
    recipientId: recipients[recipient]!.id,
    stepId: stepIds[step]!,
    inboxConnectionId: mailbox.id,
    type,
    dedupeKey: `report-${ws}-${++n}`,
    occurredAt: ago(days),
    createdAt: ago(days),
    ...extra,
  });
  // Last 30 days: 4 sent, 1 rejected while sending, 1 soft bounce, 1 reply (positive), 1 meeting.
  await p.messageEvent.createMany({
    data: [
      event('SENT', 0, 0, 6),
      event('SENT', 1, 0, 6),
      event('SENT', 0, 1, 3),
      event('SENT', 1, 1, 3),
      event('BOUNCED', 1, 1, 3, { messageId: refused.id, metadata: { bounceType: 'HARD' } }),
      event('BOUNCED', 1, 0, 6, { metadata: { bounceType: 'SOFT' } }),
      event('REPLIED', 0, 1, 2),
      event('POSITIVE_REPLY', 0, 1, 2),
      event('MEETING_BOOKED', 0, 1, 1),
      event('SENT', 0, 0, 45),
    ],
  });
  await p.meeting.create({
    data: {
      workspaceId,
      contactId: first.id,
      campaignId,
      source: 'MANUAL',
      notes: 'PRIVATE-NOTE',
      startsAt: new Date(Date.now() + DAY),
      endsAt: new Date(Date.now() + DAY + 1_800_000),
    },
  });
  await p.auditLog.createMany({
    data: [
      { to: 'PAUSED', reason: 'BOUNCE_RATE', automatic: true },
      { to: 'CONNECTED', reason: null, automatic: false },
    ].map((metadata, i) => ({
      workspaceId,
      actorType: 'SYSTEM' as const,
      action: 'mailbox.status_changed',
      targetType: 'inbox_connection',
      targetId: mailbox.id,
      metadata,
      createdAt: ago(3 - i),
    })),
  });
}

/** Forget cached figures of this workspace, as after 60 seconds. */
async function clearCache(): Promise<void> {
  const keys = await h.redis.keys(`*${ws}:analytics:*`);
  if (keys.length) await h.redis.del(...keys);
}

const range = 'range=30d';
const READS = () => [
  'analytics',
  'analytics/deliverability',
  'analytics/usage',
  `analytics/campaigns/${campaignId}`,
];
const EXPORTS: Array<[string, Record<string, string>]> = [
  ['exports/leads', {}],
  ['exports/campaign-results', { range: '30d' }],
  ['exports/meetings', {}],
];
const lines = (text: string) => text.slice(1).split('\r\n').filter(Boolean);

beforeAll(async () => {
  h = await Harness.create();
  owner = await h.verifiedUser('report-owner');
  ws = await h.createWorkspace(owner.client, 'Report Co');
  await h.allowSeats(ws, 5);
  admin = await h.addMember(owner.client, ws, 'ADMIN', 'report-admin');
  member = await h.addMember(owner.client, ws, 'MEMBER', 'report-member');
  reader = await h.addMember(owner.client, ws, 'READ_ONLY', 'report-reader');
  outsider = await h.verifiedUser('report-outsider');
  outsiderWs = await h.createWorkspace(outsider.client, 'Outsider Co');
  await seed();
});
afterAll(async () => h?.close());

describe('reports', () => {
  it('shows the same figures before and after the rollup', async () => {
    const read = async () => {
      await clearCache();
      const bodies: unknown[] = [];
      for (const p of READS()) {
        const res = await owner.client.get(path(`${p}?${range}`));
        expect(res.status, p).toBe(200);
        bodies.push(res.body);
      }
      return bodies;
    };
    const live = await read();
    await h.app.get(AnalyticsRollup).rollup(ws);
    expect(await h.prisma.campaignDailyStat.count({ where: { workspaceId: ws } })).toBeGreaterThan(
      0,
    );
    expect(await read()).toEqual(live);
  });

  it('reports one campaign overall, per step and per mailbox (ANA-02)', async () => {
    const res = await owner.client.get(path(`analytics/campaigns/${campaignId}?${range}`));
    const report = CampaignReportSchema.parse(res.body);
    expect(report.series).toHaveLength(30);
    expect(report.series.reduce((s, d) => s + d.sent, 0)).toBe(4);
    const kpi = Object.fromEntries(report.kpis.map((k) => [k.key, k.value]));
    expect(kpi).toMatchObject({ emailsSent: 4, replyRate: 0.5, meetingsBooked: 1 });
    // 1 hard bounce of 4 sent and 1 rejected; the soft bounce does not count.
    expect(kpi.hardBounceRate).toBeCloseTo(1 / 5);
    expect(report.steps.map((s) => [s.stepOrder, s.sent, s.replies, s.hardBounced])).toEqual([
      [1, 2, 0, 0],
      [2, 2, 1, 1],
    ]);
    expect(report.mailboxes).toEqual([
      expect.objectContaining({ id: mailboxId, sent: 4, contacted: 2, positive: 1 }),
    ]);
  });

  it('reports bounces, DNS and pauses per mailbox and domain (ANA-03)', async () => {
    const res = await owner.client.get(path(`analytics/deliverability?${range}`));
    const d = DeliverabilitySchema.parse(res.body);
    const bounces = { sent: 4, hardBounced: 1, softBounced: 1, rejected: 1, hardBounceRate: 0.2 };
    expect(d.mailboxes).toEqual([expect.objectContaining({ id: mailboxId, ...bounces })]);
    expect(d.domains).toEqual([expect.objectContaining({ mailboxes: 1, spf: 'PASS', ...bounces })]);
    expect(d.pauses).toEqual([
      expect.objectContaining({ mailboxId, reason: 'BOUNCE_RATE', automatic: true }),
    ]);
    expect(JSON.stringify(res.body)).not.toMatch(/SECRET|credential/i);
  });

  it('reports use against the plan (ANA-04)', async () => {
    const res = await owner.client.get(path(`analytics/usage?${range}`));
    const u = UsageSchema.parse(res.body);
    expect(u.credits).toMatchObject({ used: 0, remaining: 150, byAction: [] });
    expect(u.limits.mailboxes.used).toBe(1);
    expect(u.limits.seats).toEqual({ used: 4, limit: 5 });
  });

  it('rejects unknown ranges and ids', async () => {
    for (const p of READS()) {
      expect((await owner.client.get(path(`${p}?range=1y`))).status, p).toBe(400);
    }
    expect((await owner.client.get(path('analytics/campaigns/nope'))).status).toBe(404);
    expect((await owner.client.get(path(`analytics/campaigns/${mailboxId}`))).status).toBe(404);
  });

  it('caches figures for 60 seconds, but never what needs attention', async () => {
    await clearCache();
    const overview = async () =>
      OverviewSchema.parse((await owner.client.get(path(`overview?${range}`))).body);
    const analytics = async () =>
      AnalyticsSchema.parse((await owner.client.get(path(`analytics?${range}`))).body);
    const sent = (o: { kpis: Array<{ key: string; value: number | null }> }) =>
      o.kpis.find((k) => k.key === 'emailsSent')!.value;
    const before = await overview();
    expect([sent(before), before.attention.repliesWaiting]).toEqual([4, 1]);
    expect(sent(await analytics())).toBe(4);

    const extra = await h.prisma.messageEvent.create({
      data: {
        workspaceId: ws,
        campaignId,
        inboxConnectionId: mailboxId,
        type: 'SENT',
        dedupeKey: `report-extra-${ws}`,
        occurredAt: ago(2),
      },
    });
    await h.prisma.task.update({
      where: { id: taskId },
      data: { status: 'DONE', completedAt: new Date() },
    });
    const cached = await overview();
    expect([sent(cached), cached.attention.repliesWaiting]).toEqual([4, 0]);
    await clearCache();
    // Stored after the rollup for an earlier day: still counted.
    expect(sent(await overview())).toBe(5);
    expect(sent(await analytics())).toBe(5);
    await h.prisma.messageEvent.delete({ where: { id: extra.id } });
    await clearCache();
  });
});

describe('exports (ANA-08)', () => {
  it('needs Owner or Admin and a recent password check', async () => {
    for (const [p, body] of EXPORTS) {
      expect((await member.client.post(path(p), body)).status, p).toBe(403);
      expect((await reader.client.post(path(p), body)).status, p).toBe(403);
    }
    await h.prisma.session.updateMany({
      where: { userId: admin.id },
      data: { reauthenticatedAt: null },
    });
    await h.flushSessionCache();
    for (const [p, body] of EXPORTS) {
      const res = await admin.client.post(path(p), body);
      expect([res.status, (res.body as { code: string }).code], p).toEqual([
        403,
        'REAUTH_REQUIRED',
      ]);
    }
    await admin.client.post('/auth/reauthenticate', { password: admin.password });
    for (const [p, body] of EXPORTS) {
      expect((await admin.client.post(path(p), body)).status, p).toBe(200);
    }
  });

  it('streams every lead once over several pages, with formula cells escaped', async () => {
    const res = await owner.client.post(path('exports/leads'), {});
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/filename="leads-\d{4}-\d\d-\d\d\.csv"$/);
    expect(res.headers['cache-control']).toBe('no-store');
    const rows = lines(res.text);
    expect(rows[0]).toMatch(/^Contact,Email,Email status/);
    expect(rows).toHaveLength(LEADS + 1);
    expect(Number(res.headers['x-export-count'])).toBe(LEADS);
    expect(new Set(rows.slice(1).map((r) => r.split(',')[1])).size).toBe(LEADS);
    expect(res.text).toContain("'=1+1");
  });

  it('writes a row per campaign and step with the figures of the report', async () => {
    const res = await owner.client.post(path('exports/campaign-results'), { range: '30d' });
    const rows = lines(res.text).map((l) => l.split(','));
    expect(rows).toHaveLength(4);
    const all = Object.fromEntries(rows[0]!.map((name, i) => [name, rows[1]![i]]));
    expect(all).toMatchObject({
      Step: 'All',
      Sent: '4',
      'Hard bounces': '1',
      'Bounce rate': '20%',
      'Reply rate': '50%',
      Meetings: '1',
    });
    expect(rows[1]![0]).toContain("'+Report Campaign");
    expect(
      (await owner.client.post(path('exports/campaign-results'), { range: '1y' })).status,
    ).toBe(400);
  });

  it('leaves meeting notes out', async () => {
    const res = await owner.client.post(path('exports/meetings'), {});
    expect(lines(res.text)).toHaveLength(2);
    expect(res.text).toContain('person0@report.example');
    expect(res.text).not.toContain('PRIVATE-NOTE');
  });

  it('audits every export with counts only', async () => {
    for (const [action, count] of [
      ['leads.exported', LEADS],
      ['campaign_results.exported', 3],
      ['meetings.exported', 1],
    ] as const) {
      const row = await h.prisma.auditLog.findFirst({
        where: { workspaceId: ws, action, actorUserId: owner.id },
      });
      expect(row?.metadata, action).toMatchObject({ count });
      expect(JSON.stringify(row?.metadata)).not.toContain('@');
    }
  });

  it('allows 10 per hour of each kind', async () => {
    let done = 0;
    while (done < 12 && (await owner.client.post(path('exports/meetings'), {})).status === 200) {
      done++;
    }
    expect(done).toBe(8); // the admin and the owner exported meetings once each above
    expect((await owner.client.post(path('exports/campaign-results'), {})).status).toBe(200);
  });
});

describe('access', () => {
  it('lets every role read, and nobody else', async () => {
    for (const p of READS()) {
      for (const user of [admin, member, reader]) {
        expect((await user.client.get(path(p))).status, p).toBe(200);
      }
      expect((await outsider.client.get(path(p))).status, p).toBe(404);
      expect((await h.client().get(path(p))).status, p).toBe(401);
    }
    for (const [p, body] of EXPORTS) {
      expect((await outsider.client.post(path(p), body)).status, p).toBe(404);
    }
  });

  it('shows another workspace nothing of this one, also from the cache', async () => {
    const own = (p: string) => `/workspaces/${outsiderWs}/${p}`;
    expect((await outsider.client.get(own(`analytics/campaigns/${campaignId}`))).status).toBe(404);
    const a = AnalyticsSchema.parse((await outsider.client.get(own(`analytics?${range}`))).body);
    expect(a.campaigns).toEqual([]);
    expect(a.kpis.find((k) => k.key === 'emailsSent')!.value).toBe(0);
    const d = DeliverabilitySchema.parse(
      (await outsider.client.get(own(`analytics/deliverability?${range}`))).body,
    );
    expect([d.mailboxes, d.domains, d.pauses]).toEqual([[], [], []]);
    for (const [p, body] of EXPORTS) {
      expect(lines((await outsider.client.post(own(p), body)).text), p).toHaveLength(1);
    }
  });
});
