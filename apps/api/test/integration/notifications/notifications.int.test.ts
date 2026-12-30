// PRD NOT-01 and NOT-02 at the HTTP level (P4.3, ADR-0067): the bell, preferences per member, what
// is emailed, nothing personal in rows or jobs, removed members and cross-tenant 404s.
import { randomUUID } from 'node:crypto';
import {
  NotificationPageSchema,
  NotificationPreferencesSchema,
  type NotificationRefs,
  type NotificationType,
  QUEUE_NAMES,
} from '@lga/contracts';
import { Notifier, QueueRegistry } from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let member: TestUser & { memberId: string };
let reader: TestUser;
let outsider: TestUser;
let ws: string;
let outsiderWs: string;
let mailboxId: string;
let address: string;

const path = (p = '', workspace = ws) => `/workspaces/${workspace}${p}`;
const notify = (
  type: NotificationType,
  userIds: string[],
  refs: NotificationRefs = {},
  occurrence?: string,
) => h.app.get(Notifier).notify({ workspaceId: ws, type, userIds, refs, occurrence });
const bell = async (user: TestUser, query = '') => {
  const res = await user.client.get(path(`/notifications${query}`));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return NotificationPageSchema.parse(res.body);
};
const unread = async (user: TestUser) =>
  ((await user.client.get(path('/notifications/unread-count'))).body as { unread: number }).unread;

beforeAll(async () => {
  h = await Harness.create();
  owner = await h.verifiedUser('ntf-owner');
  ws = await h.createWorkspace(owner.client, 'Notify Co');
  await h.allowSeats(ws, 10);
  member = await h.addMember(owner.client, ws, 'MEMBER', 'ntf-member');
  reader = await h.addMember(owner.client, ws, 'READ_ONLY', 'ntf-reader');
  outsider = await h.verifiedUser('ntf-outsider');
  outsiderWs = await h.createWorkspace(outsider.client, 'Outsider Co');
  address = `sam-${ws.slice(-6)}@gmail.com`;
  mailboxId = (
    await h.prisma.inboxConnection.create({
      data: {
        workspaceId: ws,
        ownerUserId: member.id,
        provider: 'SMTP_IMAP',
        status: 'ERROR',
        statusReason: 'IMAP_UNREACHABLE',
        emailAddress: address,
        emailNormalized: address,
        dailyLimit: 30,
      },
    })
  ).id;
});
afterAll(async () => {
  await h?.close();
});

describe('the bell (NOT-01)', () => {
  it('shows the text at read time; rows and jobs hold ids only', async () => {
    await h.drainNotifications();
    await notify('mailbox.attention', [member.id, owner.id, outsider.id], { mailboxId });
    const [item] = (await bell(member)).data;
    expect(item).toMatchObject({
      type: 'mailbox.attention',
      title: `${address} needs attention`,
      path: 'integrations',
      readAt: null,
    });
    const rows = await h.prisma.notification.findMany({ where: { workspaceId: ws } });
    // The outsider is not a member: nothing for them.
    expect(rows.map((r) => r.userId).sort()).toEqual([member.id, owner.id].sort());
    expect(rows.every((r) => r.emailRequestedAt === null)).toBe(true);
    const jobs = await h.app
      .get(QueueRegistry)
      .get(QUEUE_NAMES.notifications)
      .getJobs(['waiting', 'delayed', 'prioritized']);
    expect(jobs.length).toBeGreaterThanOrEqual(2);
    for (const secret of [address, member.email])
      expect(JSON.stringify([rows, jobs.map((j) => j.data as unknown)])).not.toContain(secret);
    expect(await h.lastEmail(member.email, 'mailbox.attention')).toBeDefined();

    // The mailbox was removed since: neutral text, no link.
    await h.prisma.inboxConnection.update({
      where: { id: mailboxId },
      data: { deletedAt: new Date() },
    });
    expect((await bell(member)).data[0]).toMatchObject({ path: null });
    await h.prisma.inboxConnection.update({ where: { id: mailboxId }, data: { deletedAt: null } });
  });

  it('tells about one occurrence once', async () => {
    const before = await unread(owner);
    const id = randomUUID();
    await Promise.all([1, 2, 3].map(() => notify('credits.low', [owner.id], {}, id)));
    expect(await unread(owner)).toBe(before + 1);
    // BIL-03 AC4: emailed too, unless the Owner turned it off.
    expect(await h.lastEmail(owner.email, 'credits.low')).toBeDefined();
  });

  it('pages, and marks one or all as read for the caller only', async () => {
    for (let i = 0; i < 3; i++) await notify('credits.empty', [member.id, reader.id]);
    const first = await bell(member, '?limit=2');
    expect(first.data).toHaveLength(2);
    const next = await bell(member, `?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`);
    const ids = [...first.data, ...next.data].map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);

    const count = await unread(member);
    const read = () => member.client.post(path(`/notifications/${first.data[0]!.id}/read`));
    expect((await read()).body).toEqual({ unread: count - 1 });
    expect((await read()).body).toEqual({ unread: count - 1 });
    expect((await member.client.post(path('/notifications/read-all'))).body).toEqual({ unread: 0 });
    // Read-only members have their own bell.
    expect(await unread(reader)).toBe(3);
  });
});

describe('preferences (NOT-02)', () => {
  it('turns optional emails off, keeps the bell, and never the critical ones', async () => {
    const url = path('/notification-preferences');
    const defaults = NotificationPreferencesSchema.parse((await member.client.get(url)).body);
    expect(defaults.dailyDigest).toBe(true);
    expect(Object.values(defaults.emails).every(Boolean)).toBe(true);

    // Two switches at once: both stay.
    await Promise.all([
      member.client.patch(url, { emails: { 'campaign.lead_run_done': false } }),
      member.client.patch(url, { dailyDigest: false }),
    ]);
    const saved = NotificationPreferencesSchema.parse((await member.client.get(url)).body);
    expect(saved).toMatchObject({
      dailyDigest: false,
      emails: { 'campaign.lead_run_done': false },
    });
    expect(saved.emails['reply.needs_response']).toBe(true);
    for (const type of ['mailbox.attention', 'nope'])
      expect((await member.client.patch(url, { emails: { [type]: false } })).status).toBe(400);
    // Someone else's choices are their own.
    const others = NotificationPreferencesSchema.parse((await owner.client.get(url)).body);
    expect(others.dailyDigest).toBe(true);

    const before = await unread(member);
    await notify('campaign.lead_run_done', [member.id], { leadRunId: randomUUID() });
    expect(await unread(member)).toBe(before + 1);
    const row = await h.prisma.notification.findFirstOrThrow({
      where: { userId: member.id, type: 'campaign.lead_run_done' },
    });
    const jobs = await h.app
      .get(QueueRegistry)
      .get(QUEUE_NAMES.notifications)
      .getJobs(['waiting', 'delayed', 'prioritized']);
    expect(jobs.some((j) => j.id?.includes(row.id))).toBe(false);
  });
});

describe('access', () => {
  it("nobody reaches another member's or another workspace's notifications", async () => {
    await notify('credits.empty', [owner.id]);
    const theirs = (await bell(owner)).data[0]!;
    expect((await bell(member)).data.map((n) => n.id)).not.toContain(theirs.id);
    const o = outsider.client;
    const calls = [
      member.client.post(path(`/notifications/${theirs.id}/read`)),
      o.get(path('/notifications')),
      o.get(path('/notifications/unread-count')),
      o.post(path(`/notifications/${theirs.id}/read`)),
      o.post(path(`/notifications/${theirs.id}/read`, outsiderWs)),
      o.post(path('/notifications/read-all')),
      o.get(path('/notification-preferences')),
      o.patch(path('/notification-preferences'), { dailyDigest: false }),
    ];
    for (const res of await Promise.all(calls)) expect(res.status).toBe(404);
    const row = await h.prisma.notification.findUniqueOrThrow({ where: { id: theirs.id } });
    expect(row.readAt).toBeNull();
  });

  it('a removed member keeps nothing here', async () => {
    expect(await h.prisma.notification.count({ where: { userId: member.id } })).toBeGreaterThan(0);
    const res = await owner.client.delete(path(`/members/${member.memberId}`));
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(await h.prisma.notification.count({ where: { userId: member.id } })).toBe(0);
  });
});
