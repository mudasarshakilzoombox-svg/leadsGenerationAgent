// Analytics (PRD ANA-01 AC3, ADR-0068): every figure read through the rollups equals a separate
// count of the raw events, whatever the state of the rollups.
import { randomUUID } from 'node:crypto';
import type { PinoLogger } from 'nestjs-pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hardBounceRate } from '@lga/contracts';
import { localDate, zonedToUtc } from '@lga/shared';
import type { MessageEventType } from '../../src/generated/prisma/enums.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import {
  AnalyticsInvalidation,
  AnalyticsRollup,
  type DailyCounts,
  dayRanges,
  type DayRange,
  EventStats,
  NO_COUNTS,
} from '../../src/modules/analytics/index.js';
import { OutreachHistoryErasure } from '../../src/modules/compliance/application/outreach-history.erasure.js';
import { ReplyEvents } from '../../src/modules/email-engine/index.js';
import {
  asPrismaService,
  createTenantFixture,
  createTestPrisma,
  destroyTenantFixture,
  type TenantFixture,
} from './fixtures.js';

/** Fixed clock: the 100 days before include the end of daylight saving in New York and Berlin. */
const NOW = new Date('2026-12-30T20:15:00.000Z');
const DAY = 86_400_000;
const ZONES = ['Asia/Kolkata', 'America/New_York', '+05:30'];

/** Mulberry32: the same "random" history on every run. */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

let prisma: PrismaClient;
let stats: EventStats;
let rollup: AnalyticsRollup;
const invalidation = new AnalyticsInvalidation();
const replyEvents = new ReplyEvents(invalidation);
const logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn() };
const fixtures: TenantFixture[] = [];

interface World {
  f: TenantFixture;
  campaigns: string[];
  mailboxes: string[];
  recipients: Array<{ id: string; campaignId: string; contactId: string; mailboxId: string }>;
  messages: Array<{ id: string; recipient: number }>;
}

async function world(label: string, timezone: string): Promise<World> {
  const f = await createTenantFixture(prisma, label);
  fixtures.push(f);
  const { workspaceId, ids } = f;
  await prisma.workspace.update({
    where: { id: workspaceId },
    data: { defaultTimezone: timezone },
  });
  const second = await prisma.campaign.create({
    data: {
      workspaceId,
      businessProfileId: ids.businessProfile,
      icpId: ids.icp,
      name: `Second ${label}`,
    },
  });
  const secondStep = await prisma.campaignStep.create({
    data: { workspaceId, campaignId: second.id, stepOrder: 1, intent: 'INTRO' },
  });
  const box = await prisma.inboxConnection.create({
    data: {
      workspaceId,
      provider: 'SMTP_IMAP',
      emailAddress: `two-${workspaceId}@fixture.test`,
      emailNormalized: `two-${workspaceId}@fixture.test`,
    },
  });
  const campaigns = [ids.campaign, second.id];
  const steps = [ids.campaignStep, secondStep.id];
  const mailboxes = [ids.inboxConnection, box.id];
  const people = Array.from({ length: 24 }, (_, i) => ({
    contact: randomUUID(),
    lead: randomUUID(),
    recipient: randomUUID(),
    c: i % 2,
    m: i % 3 === 0 ? 1 : 0,
  }));
  await prisma.contact.createMany({
    data: people.map((p, i) => ({
      id: p.contact,
      workspaceId,
      fullName: `Person ${i}`,
      email: `p${i}@${workspaceId}.example`,
      emailNormalized: `p${i}@${workspaceId}.example`,
      lawfulBasis: 'LEGITIMATE_INTEREST' as const,
      source: 'MANUAL' as const,
    })),
  });
  await prisma.lead.createMany({
    data: people.map((p) => ({ id: p.lead, workspaceId, contactId: p.contact, icpId: ids.icp })),
  });
  await prisma.campaignRecipient.createMany({
    data: people.map((p) => ({
      id: p.recipient,
      workspaceId,
      campaignId: campaigns[p.c]!,
      leadId: p.lead,
      contactId: p.contact,
      inboxConnectionId: mailboxes[p.m]!,
      status: 'COMPLETED' as const,
    })),
  });
  const messages = Array.from({ length: 120 }, (_, i) => ({
    id: randomUUID(),
    recipient: i % people.length,
  }));
  await prisma.message.createMany({
    data: messages.map((m, i) => {
      const p = people[m.recipient]!;
      return {
        id: m.id,
        workspaceId,
        conversationId: ids.conversation,
        inboxConnectionId: mailboxes[p.m]!,
        recipientId: p.recipient,
        contactId: p.contact,
        stepId: i < people.length ? steps[p.c]! : null,
        direction: 'OUTBOUND' as const,
        status: 'SENT' as const,
        rfcMessageId: `<${m.id}@fixture.test>`,
        fromEmail: 'sender@fixture.test',
        toEmails: ['x@example.test'],
        sentAt: new Date(NOW.getTime() - DAY),
      };
    }),
  });
  return {
    f,
    campaigns,
    mailboxes,
    recipients: people.map((p) => ({
      id: p.recipient,
      campaignId: campaigns[p.c]!,
      contactId: p.contact,
      mailboxId: mailboxes[p.m]!,
    })),
    messages,
  };
}

/** Random history over 100 days, stored long before any rollup. */
async function history(w: World, seed: number, n: number, storedAt: Date): Promise<void> {
  const rnd = random(seed);
  const { workspaceId, ids } = w.f;
  const { defaultTimezone: tz } = await prisma.workspace.findUniqueOrThrow({
    where: { id: workspaceId },
  });
  const step = (campaignId: string) =>
    campaignId === ids.campaign && rnd() < 0.8 ? ids.campaignStep : null;
  const rows: Array<Record<string, unknown>> = [];
  const push = (
    type: MessageEventType,
    dedupeKey: string,
    messageIndex: number | null,
    metadata: object = {},
  ) => {
    const m = messageIndex === null ? null : w.messages[messageIndex]!;
    const r = w.recipients[m ? m.recipient : Math.floor(rnd() * w.recipients.length)]!;
    rows.push({
      workspaceId,
      type,
      dedupeKey,
      metadata,
      messageId: m?.id ?? null,
      campaignId: r.campaignId,
      stepId: step(r.campaignId),
      recipientId: r.id,
      contactId: r.contactId,
      inboxConnectionId: r.mailboxId,
      occurredAt: new Date(NOW.getTime() - Math.floor(rnd() * 100 * DAY)),
      createdAt: storedAt,
    });
  };
  // Messages 0-89 were sent; 90-119 were refused or failed while sending.
  w.messages.slice(0, 90).forEach((m, i) => push('SENT', `sent_${m.id}`, i));
  for (let i = 0; i < n; i++) push('SENT', `sent_x${seed}_${i}`, null);
  w.messages.forEach((m, i) => {
    const roll = rnd();
    if (i >= 90) {
      if (roll < 0.5) push('BOUNCED', `bounce_${m.id}_hard`, i, { bounceType: 'HARD' });
      else push('FAILED', `failed_${m.id}`, i, { class: 'PERMANENT' });
    } else if (roll < 0.15) push('BOUNCED', `bounce_${m.id}_hard`, i, { bounceType: 'HARD' });
    else if (roll < 0.35) push('BOUNCED', `bounce_${m.id}_soft`, i, { bounceType: 'SOFT' });
  });
  w.recipients.forEach((r, i) => {
    if (i % 2) push('REPLIED', `reply_${r.id}`, i);
    if (i % 4 === 1) push('POSITIVE_REPLY', `positive_${r.id}`, i);
    if (i % 5 === 0) push('UNSUBSCRIBED', `unsub_${r.id}`, i);
    if (i % 6 === 0) push('MEETING_BOOKED', `meeting_${r.id}`, null);
  });
  // A meeting logged from a contact: no campaign, no mailbox.
  rows.push({
    workspaceId,
    type: 'MEETING_BOOKED',
    dedupeKey: `meeting_alone_${seed}`,
    contactId: ids.contact,
    occurredAt: new Date(NOW.getTime() - 40 * DAY),
    createdAt: storedAt,
  });
  // Exactly on, and a millisecond before, the first instant of the 30-day range.
  const { from } = dayRanges(30, tz, NOW).current;
  const [year, month, day] = from.split('-').map(Number) as [number, number, number];
  const start = zonedToUtc({ year, month, day, hour: 0, minute: 0 }, tz);
  [start, new Date(start.getTime() - 1)].forEach((at, i) => {
    push('SENT', `sent_edge${seed}_${i}`, null);
    rows.at(-1)!.occurredAt = at;
  });
  await prisma.messageEvent.createMany({ data: rows as never });
}

type Raw = Awaited<ReturnType<typeof rawEvents>>[number];
const rawEvents = (workspaceId: string) => prisma.messageEvent.findMany({ where: { workspaceId } });

/** The local day of an event; each is asked for many times. */
const days = new Map<string, string>();
function dayOf(e: Raw, timezone: string): string {
  const key = `${e.occurredAt.getTime()} ${timezone}`;
  const day = days.get(key) ?? localDate(e.occurredAt, timezone);
  days.set(key, day);
  return day;
}

/** The reference: plain JavaScript over all events, sharing no code with the rollups. */
function recount(events: Raw[], range: DayRange, timezone: string, key: (e: Raw) => string | null) {
  const sent = new Set(events.filter((e) => e.type === 'SENT').map((e) => e.dedupeKey));
  const out = new Map<string, DailyCounts>();
  for (const e of events) {
    const day = dayOf(e, timezone);
    const k = key(e);
    if (k === null || day < range.from || day > range.to) continue;
    const c = out.get(k) ?? { ...NO_COUNTS };
    out.set(k, c);
    if (e.type === 'SENT') c.sent++;
    if (e.type === 'FAILED') c.failed++;
    if (e.type === 'REPLIED') c.replied++;
    if (e.type === 'POSITIVE_REPLY') c.positive++;
    if (e.type === 'UNSUBSCRIBED') c.unsubscribed++;
    if (e.type === 'MEETING_BOOKED') c.meetings++;
    if (e.type === 'BOUNCED' && e.dedupeKey.endsWith('_soft')) c.softBounced++;
    if (e.type === 'BOUNCED' && !e.dedupeKey.endsWith('_soft')) {
      c.hardBounced++;
      if (e.messageId && !sent.has(`sent_${e.messageId}`)) c.rejected++;
    }
  }
  return out;
}

function distinct(
  events: Raw[],
  range: DayRange,
  tz: string,
  type: MessageEventType,
  only: object,
) {
  const match = Object.entries(only) as Array<[keyof Raw, unknown]>;
  return new Set(
    events
      .filter((e) => {
        const day = dayOf(e, tz);
        return (
          e.type === type &&
          e.recipientId !== null &&
          day >= range.from &&
          day <= range.to &&
          match.every(([k, v]) => e[k] === v)
        );
      })
      .map((e) => e.recipientId),
  ).size;
}

const sorted = (m: Map<string, unknown>) => [...m].sort(([a], [b]) => a.localeCompare(b));

/** Compares every way of reading with the reference, for every range and period. */
async function expectExact(w: World, timezone: string): Promise<void> {
  const { workspaceId } = w.f;
  const events = await rawEvents(workspaceId);
  const window = await stats.window(workspaceId);
  expect(window.timezone).toBe(timezone);
  for (const span of [7, 30, 90]) {
    const { current, previous } = dayRanges(span, timezone, NOW);
    for (const range of [current, previous, { from: previous.from, to: current.to }]) {
      const only = { campaignIds: [w.campaigns[0]!] };
      const day = (e: Raw) => dayOf(e, timezone);
      const expected: Array<[Promise<Map<string, DailyCounts>>, (e: Raw) => string | null]> = [
        [stats.counts(window, range, 'day'), day],
        [
          stats.counts(window, range, 'day', only),
          (e) => (e.campaignId === w.campaigns[0] ? day(e) : null),
        ],
        [stats.counts(window, range, 'campaign'), (e) => e.campaignId],
        [stats.counts(window, range, 'mailbox'), (e) => e.inboxConnectionId],
        [
          stats.counts(window, range, 'mailbox', only),
          (e) => (e.campaignId === w.campaigns[0] ? e.inboxConnectionId : null),
        ],
        [
          stats.counts(window, range, 'mailboxDay'),
          (e) => (e.inboxConnectionId ? `${e.inboxConnectionId}/${day(e)}` : null),
        ],
        [stats.steps(window, range, w.campaigns), (e) => e.stepId],
      ];
      for (const [actual, key] of expected) {
        expect(sorted(await actual)).toEqual(sorted(recount(events, range, timezone, key)));
      }
      const all = (await stats.people(window, range, 'all')).get('all');
      expect(all?.contacted ?? 0).toBe(distinct(events, range, timezone, 'SENT', {}));
      const byCampaign = await stats.people(window, range, 'campaign');
      for (const campaignId of w.campaigns) {
        const p = byCampaign.get(campaignId);
        const people = (type: MessageEventType) =>
          distinct(events, range, timezone, type, { campaignId });
        expect(p?.contacted ?? 0).toBe(people('SENT'));
        expect(p?.replied ?? 0).toBe(people('REPLIED'));
        expect(p?.positive ?? 0).toBe(people('POSITIVE_REPLY'));
      }
    }
  }
}

const statRows = async (workspaceId: string) => ({
  campaigns: await prisma.campaignDailyStat.findMany({
    where: { workspaceId },
    orderBy: [{ campaignId: 'asc' }, { date: 'asc' }],
  }),
  mailboxes: await prisma.mailboxDailyStat.findMany({
    where: { workspaceId },
    orderBy: [{ inboxConnectionId: 'asc' }, { date: 'asc' }],
  }),
});

beforeAll(() => {
  prisma = createTestPrisma();
  stats = new EventStats(asPrismaService(prisma));
  rollup = new AnalyticsRollup(asPrismaService(prisma), logger as unknown as PinoLogger);
});
afterAll(async () => {
  for (const f of fixtures) await destroyTenantFixture(prisma, f);
  await prisma.$disconnect();
});

describe.each(ZONES)('reconciliation in %s', (timezone) => {
  const stored = new Date(Date.now() - 2 * DAY);
  let w: World;
  beforeAll(async () => {
    w = await world('ana', timezone);
    await history(w, ZONES.indexOf(timezone) + 1, 300, stored);
  });

  it('is exact without rollups, after the first one, and with later events', async () => {
    const { workspaceId } = w.f;
    await expectExact(w, timezone);

    await rollup.rollup(workspaceId, NOW);
    expect((await stats.window(workspaceId)).liveFrom).toBe(localDate(NOW, timezone));
    await expectExact(w, timezone);

    // A reply synced weeks late belongs to an old day: that day on is live until the next rollup.
    const late = new Date(NOW.getTime() - 35 * DAY);
    const reply = await prisma.messageEvent.create({
      data: {
        workspaceId,
        type: 'REPLIED',
        dedupeKey: `reply_late_${workspaceId}`,
        campaignId: w.campaigns[0]!,
        recipientId: w.recipients[0]!.id,
        inboxConnectionId: w.mailboxes[0]!,
        occurredAt: late,
      },
    });
    expect((await stats.window(workspaceId)).liveFrom).toBe(localDate(late, timezone));
    await expectExact(w, timezone);
    await rollup.rollup(workspaceId, NOW);
    await expectExact(w, timezone);
    // Events of the last minutes count as new once more; later they are part of the rollup.
    await prisma.messageEvent.update({ where: { id: reply.id }, data: { createdAt: stored } });
    expect((await stats.window(workspaceId)).liveFrom).toBe(localDate(NOW, timezone));
    await expectExact(w, timezone);
  });

  it('writes the same rows when repeated', async () => {
    const { workspaceId } = w.f;
    await rollup.rollup(workspaceId, NOW);
    const first = await statRows(workspaceId);
    expect(first.campaigns.length).toBeGreaterThan(50);
    await rollup.rollup(workspaceId, NOW);
    await rollup.rollup(workspaceId, NOW, 3);
    await rollup.rollup(workspaceId, NOW, 0, true);
    expect(await statRows(workspaceId)).toEqual(first);
  });

  it('stays exact when a positive reply is taken back and a meeting is canceled', async () => {
    const { workspaceId } = w.f;
    const events = await rawEvents(workspaceId);
    const positive = events.find((e) => e.type === 'POSITIVE_REPLY')!;
    const meeting = events.find((e) => e.type === 'MEETING_BOOKED' && e.campaignId)!;
    await prisma.$transaction(async (tx) => {
      await replyEvents.removePositive(tx as never, workspaceId, positive.messageId!);
      await replyEvents.removeMeeting(
        tx as never,
        workspaceId,
        meeting.dedupeKey.replace('meeting_', ''),
      );
    });
    expect(await rawEvents(workspaceId)).toHaveLength(events.length - 2);
    await expectExact(w, timezone);
    await rollup.rollup(workspaceId, NOW);
    await expectExact(w, timezone);
  });

  it('stays exact when an erasure clears the person from the events', async () => {
    const { workspaceId } = w.f;
    const before = recount(
      await rawEvents(workspaceId),
      { from: '0000-01-01', to: '9999-12-31' },
      timezone,
      () => 'all',
    );
    const bounced = (await rawEvents(workspaceId)).find((e) => e.type === 'BOUNCED')!;
    const person = w.recipients.find((r) => r.id === bounced.recipientId)!;
    await prisma.$transaction((tx) =>
      new OutreachHistoryErasure().erase(
        tx as never,
        {
          workspaceId,
          emails: [`nobody@${workspaceId}.example`],
          contactIds: [person.contactId],
          leadIds: [],
        } as never,
      ),
    );
    const after = await prisma.messageEvent.findUniqueOrThrow({ where: { id: bounced.id } });
    expect(after).toMatchObject({
      recipientId: null,
      contactId: null,
      metadata: { bounceType: (bounced.metadata as { bounceType: string }).bounceType },
    });
    const range = { from: '0000-01-01', to: '9999-12-31' };
    expect(recount(await rawEvents(workspaceId), range, timezone, () => 'all')).toEqual(before);
    await expectExact(w, timezone);
    await rollup.rollup(workspaceId, NOW, 0, true);
    await expectExact(w, timezone);
  });

  it('counts everything live after a time zone change, then rolls up again', async () => {
    const { workspaceId } = w.f;
    const next = timezone === 'Asia/Kolkata' ? 'Pacific/Auckland' : 'Asia/Kolkata';
    await prisma.workspace.update({
      where: { id: workspaceId },
      data: { defaultTimezone: next },
    });
    expect((await stats.window(workspaceId)).liveFrom).toBeNull();
    await expectExact(w, next);
    await rollup.hourly(NOW);
    expect((await stats.window(workspaceId)).liveFrom).toBe(localDate(NOW, next));
    await expectExact(w, next);
  });
});

describe('rollup passes', () => {
  it('keeps a removal that happens while a rollup runs', async () => {
    const w = await world('race', 'UTC');
    const { workspaceId } = w.f;
    await history(w, 9, 50, new Date(Date.now() - 2 * DAY));
    const positive = (await rawEvents(workspaceId)).find((e) => e.type === 'POSITIVE_REPLY')!;
    // The removal has deleted the event but not committed; there is no rollup row yet.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let removed!: () => void;
    const deleted = new Promise<void>((resolve) => (removed = resolve));
    const removal = prisma.$transaction(
      async (tx) => {
        await tx.messageEvent.delete({ where: { id: positive.id } });
        removed();
        await held;
        await invalidation.eventsRemoved(tx, workspaceId, [positive.occurredAt]);
      },
      { timeout: 20_000 },
    );
    await deleted;
    // This rollup still sees the event and stores it.
    await rollup.rollup(workspaceId, NOW);
    release();
    await removal;
    await expectExact(w, 'UTC');
    // And the other order: rollup and removals at the same time, many times.
    const meetings = (await rawEvents(workspaceId)).filter((e) => e.type === 'MEETING_BOOKED');
    await Promise.all([
      ...meetings.map((m) =>
        prisma.$transaction((tx) =>
          replyEvents.removeMeeting(tx as never, workspaceId, m.dedupeKey.replace('meeting_', '')),
        ),
      ),
      rollup.rollup(workspaceId, NOW),
      rollup.rollup(workspaceId, NOW),
    ]);
    await expectExact(w, 'UTC');
  });

  it('reports and rebuilds a day whose rollup is wrong', async () => {
    const w = await world('check', 'UTC');
    const { workspaceId } = w.f;
    await history(w, 11, 400, new Date(Date.now() - 2 * DAY));
    await rollup.rollup(workspaceId, NOW);
    expect(await rollup.check(workspaceId, NOW)).toBe(true);
    await prisma.campaignDailyStat.updateMany({
      where: { workspaceId, date: new Date('2026-12-29T00:00:00Z') },
      data: { sent: { increment: 5 } },
    });
    expect(await rollup.check(workspaceId, NOW)).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      { workspaceId, date: '2026-12-29' },
      'Analytics rollup differs from events',
    );
    await expectExact(w, 'UTC');
    expect(await rollup.check(workspaceId, NOW)).toBe(true);
  });

  it('never mixes workspaces', async () => {
    const [a, b] = [await world('iso-a', 'UTC'), await world('iso-b', 'UTC')];
    await history(a, 21, 40, new Date(Date.now() - 2 * DAY));
    await rollup.rollup(a.f.workspaceId, NOW);
    await rollup.rollup(b.f.workspaceId, NOW);
    await expectExact(a, 'UTC');
    const window = await stats.window(b.f.workspaceId);
    const { current } = dayRanges(90, 'UTC', NOW);
    expect(await stats.counts(window, current, 'day')).toEqual(new Map());
    // Another workspace's campaign id reads nothing.
    const foreign = { campaignIds: a.campaigns };
    expect(await stats.counts(window, current, 'campaign', foreign)).toEqual(new Map());
    expect(await stats.steps(window, current, a.campaigns)).toEqual(new Map());
  });
});

it('gives a meeting the step and mailbox of the last email sent', async () => {
  const w = await world('meet', 'UTC');
  const { workspaceId, ids } = w.f;
  const r = w.recipients[0]!;
  const meetingId = randomUUID();
  await prisma.$transaction((tx) =>
    replyEvents.recordMeeting(tx as never, {
      workspaceId,
      meetingId,
      contactId: r.contactId,
      recipientId: r.id,
      at: NOW,
    }),
  );
  const event = await prisma.messageEvent.findFirstOrThrow({
    where: { workspaceId, dedupeKey: `meeting_${meetingId}` },
  });
  expect(event).toMatchObject({ campaignId: ids.campaign, inboxConnectionId: r.mailboxId });
});

it('counts a refused email as an attempt, so the bounce rate stays within 100%', () => {
  expect(hardBounceRate({ sent: 1, hardBounced: 3, rejected: 3 })).toBe(0.75);
  expect(hardBounceRate({ sent: 0, hardBounced: 2, rejected: 2 })).toBe(1);
  expect(hardBounceRate({ sent: 0, hardBounced: 0, rejected: 0 })).toBeNull();
});
