/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD SND-05 (unsubscribe), SND-07 (pause, resume, stop), SA-02 (standing effects) and SA-03
// (kill switch admin) at the HTTP level (P3.5, ADR-0062): permissions per role, If-Match,
// cross-tenant 404s, the bounce-pause rule for Members, the /u/:token page and one-click POST
// (no cookies, no Origin), idempotency and the protected suppression, and the admin routes.
import { randomBytes } from 'node:crypto';
import {
  CampaignSetupSchema,
  LaunchResultSchema,
  StopEnrollmentsResultSchema,
} from '@lga/contracts';
import { UnsubscribeTokens } from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_PREFIX } from '../../../src/configure-app.js';
import { httpClient } from '../../test-app.js';
import { Harness, type TestUser } from '../auth/harness.js';

const ADMIN_IP = '198.18.250.250';

let h: Harness;
let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let ws: string;
let outsiderWs: string;
let profileId: string;
let icpId: string;
let mailboxId: string;
let memberMailboxId: string;
const c: Record<string, string> = {};
let outsiderContact: string;

const path = (p = '') => `/workspaces/${ws}${p}`;
const idem = () => ({ 'Idempotency-Key': `ctl-${randomBytes(8).toString('hex')}` });
const ifMatch = (etag: string) => ({ 'If-Match': etag });

async function etagOf(user: TestUser, campaignId: string): Promise<string> {
  const res = await user.client.get(path(`/campaigns/${campaignId}/setup`));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.headers.etag as string;
}

/** A campaign created through the API, then made Active as a launch would (tested elsewhere). */
async function activeCampaign(user: TestUser, mailbox: string, leads: string[], name: string) {
  const created = await user.client.post(
    path('/campaigns'),
    { name, businessProfileId: profileId, icpId },
    idem(),
  );
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = CampaignSetupSchema.parse(created.body).id;
  const patched = await user.client.patch(
    path(`/campaigns/${id}`),
    { mailboxes: [{ inboxConnectionId: mailbox, weight: 1 }] },
    ifMatch(created.headers.etag as string),
  );
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  if (leads.length) {
    const enrolled = await user.client.post(
      path(`/campaigns/${id}/enrollments`),
      { source: { kind: 'contacts', contactIds: leads.map((k) => c[k]!) } },
      idem(),
    );
    expect(enrolled.status, JSON.stringify(enrolled.body)).toBe(200);
  }
  await h.prisma.campaign.update({
    where: { id },
    data: { status: 'ACTIVE', launchedAt: new Date(), rowVersion: { increment: 1 } },
  });
  await h.prisma.campaignRecipient.updateMany({
    where: { campaignId: id },
    data: { status: 'ACTIVE', nextActionAt: new Date() },
  });
  return id;
}

const recipients = (campaignId: string) =>
  h.prisma.campaignRecipient.findMany({
    where: { campaignId },
    orderBy: { enrolledAt: 'asc' },
  });

beforeAll(async () => {
  h = await Harness.create({ ADMIN_IP_ALLOWLIST: ADMIN_IP });
  owner = await h.verifiedUser('ctl-owner');
  ws = await h.createWorkspace(owner.client, 'Controls Co');
  await h.allowSeats(ws, 10);
  admin = await h.addMember(owner.client, ws, 'ADMIN', 'ctl-admin');
  member = await h.addMember(owner.client, ws, 'MEMBER', 'ctl-member');
  reader = await h.addMember(owner.client, ws, 'READ_ONLY', 'ctl-reader');
  outsider = await h.verifiedUser('ctl-outsider');
  outsiderWs = await h.createWorkspace(outsider.client, 'Outsider Co');

  const p = h.prisma;
  await p.workspace.update({
    where: { id: ws },
    data: {
      planKey: 'starter',
      physicalAddress: { line1: '1 Market St', city: 'London', country: 'GB' },
      privacyNoticeUrl: 'https://controls.example/privacy',
    },
  });
  profileId = (
    await p.businessProfile.create({
      data: {
        workspaceId: ws,
        name: 'Controls Profile',
        websiteUrl: 'https://controls.example',
        domain: `controls-${ws.slice(-6)}.example`,
        status: 'READY',
      },
    })
  ).id;
  icpId = (
    await p.icp.create({
      data: {
        workspaceId: ws,
        businessProfileId: profileId,
        name: 'Controls ICP',
        status: 'ACTIVE',
      },
    })
  ).id;
  const company = (
    await p.company.create({ data: { workspaceId: ws, name: 'Acme', domain: 'acme-ctl.example' } })
  ).id;
  for (let i = 1; i <= 12; i++) {
    const key = `l${i}`;
    const email = `${key}-${ws.slice(-6)}@acme-ctl.example`;
    c[key] = (
      await p.contact.create({
        data: {
          workspaceId: ws,
          companyId: company,
          firstName: `Lead${i}`,
          fullName: `Lead${i} Person`,
          email,
          emailNormalized: email,
          emailStatus: 'VALID',
          country: 'US',
          lawfulBasis: 'LEGITIMATE_INTEREST',
          source: 'DISCOVERY',
        },
      })
    ).id;
    await p.lead.create({ data: { workspaceId: ws, contactId: c[key], icpId, tier: 'A' } });
  }
  const mailbox = async (key: string, ownerUserId: string) =>
    (
      await p.inboxConnection.create({
        data: {
          workspaceId: ws,
          ownerUserId,
          provider: 'SMTP_IMAP',
          status: 'CONNECTED',
          emailAddress: `${key}-${ws.slice(-6)}@gmail.com`,
          emailNormalized: `${key}-${ws.slice(-6)}@gmail.com`,
          dailyLimit: 30,
        },
      })
    ).id;
  mailboxId = await mailbox('owner', owner.id);
  memberMailboxId = await mailbox('member', member.id);

  const email = `other-${outsiderWs.slice(-6)}@other.example`;
  outsiderContact = (
    await p.contact.create({
      data: {
        workspaceId: outsiderWs,
        email,
        emailNormalized: email,
        emailStatus: 'VALID',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'DISCOVERY',
      },
    })
  ).id;
});

afterAll(async () => {
  await h?.close();
});

describe('pause and resume (SND-07)', () => {
  it('pauses with If-Match, releases queued sends and resumes', async () => {
    const id = await activeCampaign(owner, mailboxId, ['l1', 'l2'], 'Pause me');
    const [first] = await recipients(id);
    await h.prisma.campaignRecipient.update({
      where: { id: first!.id },
      data: { scheduledSendAt: new Date(Date.now() + 60_000) },
    });

    const reading = await reader.client.post(path(`/campaigns/${id}/pause`), {}, ifMatch('"1"'));
    expect(reading.status).toBe(403);
    const foreign = await outsider.client.post(
      `/workspaces/${outsiderWs}/campaigns/${id}/pause`,
      {},
      ifMatch('"1"'),
    );
    expect(foreign.status).toBe(404);
    const stale = await owner.client.post(path(`/campaigns/${id}/pause`), {}, ifMatch('"1"'));
    expect(stale.status).toBe(412);

    const paused = await owner.client.post(
      path(`/campaigns/${id}/pause`),
      {},
      ifMatch(await etagOf(owner, id)),
    );
    expect(paused.status, JSON.stringify(paused.body)).toBe(200);
    expect(LaunchResultSchema.parse(paused.body).campaign).toMatchObject({
      status: 'PAUSED',
      pausedReason: 'MANUAL',
    });
    expect((await recipients(id)).every((r) => r.scheduledSendAt === null)).toBe(true);
    expect(
      await h.prisma.auditLog.count({
        where: { workspaceId: ws, action: 'campaign.paused', targetId: id },
      }),
    ).toBe(1);

    const again = await owner.client.post(
      path(`/campaigns/${id}/pause`),
      {},
      ifMatch(await etagOf(owner, id)),
    );
    expect(again.status).toBe(409);

    const checks = await owner.client.get(path(`/campaigns/${id}/resume-checks`));
    expect(checks.status).toBe(200);
    expect(checks.body.ready).toBe(true);

    const resumed = await owner.client.post(
      path(`/campaigns/${id}/resume`),
      {},
      ifMatch(await etagOf(owner, id)),
    );
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    expect(resumed.body.campaign).toMatchObject({ status: 'ACTIVE', pausedReason: null });
  });

  it('Members control only their own campaigns; a bounce pause needs an Owner or Admin', async () => {
    const ownerCampaign = await activeCampaign(owner, mailboxId, ['l3'], 'Owner campaign');
    const denied = await member.client.post(
      path(`/campaigns/${ownerCampaign}/pause`),
      {},
      ifMatch(await etagOf(member, ownerCampaign)),
    );
    expect(denied.status).toBe(403);

    const mine = await activeCampaign(member, memberMailboxId, ['l4'], 'Member campaign');
    await h.prisma.campaign.update({
      where: { id: mine },
      data: { status: 'PAUSED', pausedReason: 'BOUNCE_THRESHOLD', rowVersion: { increment: 1 } },
    });
    const refused = await member.client.post(
      path(`/campaigns/${mine}/resume`),
      {},
      ifMatch(await etagOf(member, mine)),
    );
    expect(refused.status).toBe(403);
    expect(refused.body.reason).toBe('BOUNCE_PAUSE_NEEDS_ADMIN');

    const byAdmin = await admin.client.post(
      path(`/campaigns/${mine}/resume`),
      {},
      ifMatch(await etagOf(admin, mine)),
    );
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).toBe(200);
    expect(byAdmin.body.campaign.status).toBe('ACTIVE');
  });

  it('refuses a resume while the workspace is RESTRICTED (SA-02)', async () => {
    const id = await activeCampaign(owner, mailboxId, ['l5'], 'Restricted');
    await owner.client.post(path(`/campaigns/${id}/pause`), {}, ifMatch(await etagOf(owner, id)));
    await h.prisma.workspace.update({
      where: { id: ws },
      data: { sendingStanding: 'RESTRICTED', standingReason: 'test' },
    });
    try {
      const res = await owner.client.post(
        path(`/campaigns/${id}/resume`),
        {},
        ifMatch(await etagOf(owner, id)),
      );
      expect(res.status).toBe(422);
      expect((res.body.checks as Array<{ id: string }>).map((x) => x.id)).toContain(
        'WORKSPACE_STANDING',
      );
    } finally {
      await h.prisma.workspace.update({
        where: { id: ws },
        data: { sendingStanding: 'GOOD', standingReason: null },
      });
    }
  });
});

describe('stop and remove leads (SND-07)', () => {
  it('stops live leads and reports the rest as skipped', async () => {
    const id = await activeCampaign(owner, mailboxId, ['l6', 'l7'], 'Stop leads');
    const rows = await recipients(id);
    const draft = await h.prisma.messageDraft.create({
      data: {
        workspaceId: ws,
        recipientId: rows[0]!.id,
        stepId: (await h.prisma.campaignStep.findFirstOrThrow({ where: { campaignId: id } })).id,
        status: 'APPROVED',
        origin: 'AI',
        subject: 's',
        bodyText: 'b',
        factIds: [],
      },
    });
    const ids = [rows[0]!.id, rows[1]!.id, '0190f0f0-0000-7000-8000-00000000dead'];

    expect(
      (await reader.client.post(path(`/campaigns/${id}/enrollments/stop`), { enrollmentIds: ids }))
        .status,
    ).toBe(403);
    expect(
      (
        await outsider.client.post(`/workspaces/${outsiderWs}/campaigns/${id}/enrollments/stop`, {
          enrollmentIds: ids,
        })
      ).status,
    ).toBe(404);

    const res = await owner.client.post(path(`/campaigns/${id}/enrollments/stop`), {
      enrollmentIds: ids,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(StopEnrollmentsResultSchema.parse(res.body)).toEqual({ updated: 2, skipped: 1 });
    expect((await recipients(id)).map((r) => [r.status, r.stopReason])).toEqual([
      ['STOPPED', 'manual_stop'],
      ['STOPPED', 'manual_stop'],
    ]);
    expect(
      (await h.prisma.messageDraft.findUniqueOrThrow({ where: { id: draft.id } })).status,
    ).toBe('SUPERSEDED');
    const twice = await owner.client.post(path(`/campaigns/${id}/enrollments/stop`), {
      enrollmentIds: ids.slice(0, 2),
    });
    expect(twice.body).toEqual({ updated: 0, skipped: 2 });
  });

  it('removes never-contacted leads from an Active campaign', async () => {
    const id = await activeCampaign(owner, mailboxId, ['l8', 'l9'], 'Remove leads');
    const rows = await recipients(id);
    await h.prisma.campaignRecipient.update({
      where: { id: rows[1]!.id },
      data: { lastSentAt: new Date(), currentStepOrder: 1 },
    });
    const res = await owner.client.post(path(`/campaigns/${id}/enrollments/remove`), {
      enrollmentIds: rows.map((r) => r.id),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ removed: 1 });
    expect((await recipients(id)).map((r) => r.id)).toEqual([rows[1]!.id]);
    expect((await h.prisma.campaign.findUniqueOrThrow({ where: { id } })).status).toBe('ACTIVE');
  });
});

describe('unsubscribe links (SND-05)', () => {
  const raw = () => httpClient(h.app);
  const tokens = () => h.app.get(UnsubscribeTokens);

  it('GET shows a page and changes nothing; POST one-click unsubscribes once', async () => {
    const id = await activeCampaign(owner, mailboxId, ['l10'], 'Unsubscribe');
    const token = tokens().issue({ workspaceId: ws, contactId: c.l10!, campaignId: id });

    const page = await raw().get(`/u/${token}`);
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toContain('text/html');
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.text).toContain('Controls Profile');
    expect(page.text).not.toContain('acme-ctl.example');
    expect(page.text).not.toContain('<script');
    expect(await h.prisma.unsubscribe.count({ where: { workspaceId: ws } })).toBe(0);

    // A mailbox provider's one-click POST: no cookies, no Origin, no CSRF header.
    const post = () => raw().post(`/u/${token}`).type('form').send('List-Unsubscribe=One-Click');
    const first = await post();
    expect(first.status).toBe(200);
    expect(first.text).toContain('You are unsubscribed');
    const second = await post();
    expect(second.status).toBe(200);

    const unsubs = await h.prisma.unsubscribe.findMany({ where: { workspaceId: ws } });
    expect(unsubs).toHaveLength(1);
    expect(unsubs[0]).toMatchObject({ method: 'ONE_CLICK', contactId: c.l10, campaignId: id });
    expect(unsubs[0]!.tokenKeyId).toMatch(/^\d+$/);
    const suppression = await h.prisma.suppression.findFirstOrThrow({
      where: { workspaceId: ws, id: unsubs[0]!.suppressionId! },
    });
    expect(suppression.reason).toBe('UNSUBSCRIBED');
    expect((await recipients(id))[0]).toMatchObject({ status: 'UNSUBSCRIBED' });
    expect(
      await h.prisma.messageEvent.findMany({ where: { workspaceId: ws, type: 'UNSUBSCRIBED' } }),
    ).toEqual([expect.objectContaining({ campaignId: id, contactId: c.l10 })]);
    expect(
      await h.prisma.auditLog.count({
        where: { workspaceId: ws, action: 'contact.unsubscribed', targetId: c.l10 },
      }),
    ).toBe(1);

    // The person's own request cannot be removed from the list.
    const removal = await owner.client.delete(path(`/suppressions/${suppression.id}`));
    expect(removal.status).toBe(409);
  });

  it('the footer form records a LINK unsubscribe, and the API prefix does not serve it', async () => {
    const id = await activeCampaign(owner, mailboxId, ['l11'], 'Footer');
    const token = tokens().issue({ workspaceId: ws, contactId: c.l11!, campaignId: id });
    expect((await raw().get(`/${API_PREFIX}/u/${token}`)).status).toBe(404);
    const res = await raw().post(`/u/${token}`).type('form').send('confirm=1');
    expect(res.status).toBe(200);
    expect(
      await h.prisma.unsubscribe.findFirst({ where: { workspaceId: ws, contactId: c.l11 } }),
    ).toMatchObject({ method: 'LINK' });
  });

  it('rejects a tampered token and never crosses workspaces', async () => {
    const id = await activeCampaign(owner, mailboxId, ['l12'], 'Tamper');
    const token = tokens().issue({ workspaceId: ws, contactId: c.l12!, campaignId: id });
    const tampered = `${token.slice(0, -2)}${token.endsWith('AA') ? 'BB' : 'AA'}`;
    expect((await raw().get(`/u/${tampered}`)).status).toBe(400);
    expect((await raw().post(`/u/${tampered}`).type('form').send('confirm=1')).status).toBe(400);
    expect((await raw().get('/u/not-a-token')).status).toBe(400);

    // A valid token for this workspace that names the other workspace's contact does nothing.
    const cross = tokens().issue({ workspaceId: ws, contactId: outsiderContact, campaignId: id });
    expect((await raw().post(`/u/${cross}`).type('form').send('confirm=1')).status).toBe(200);
    expect(await h.prisma.unsubscribe.count({ where: { contactId: outsiderContact } })).toBe(0);
    expect(await h.prisma.suppression.count({ where: { workspaceId: outsiderWs } })).toBe(0);
  });
});

describe('Super Admin routes (SA-02, SA-03)', () => {
  let superAdmin: TestUser;

  beforeAll(async () => {
    superAdmin = await h.verifiedUser('ctl-super');
    await h.prisma.user.update({
      where: { id: superAdmin.id },
      data: { platformRole: 'SUPER_ADMIN' },
    });
    await h.flushSessionCache();
    Object.assign(superAdmin.client, { ip: ADMIN_IP });
  });

  it('are hidden from everyone else (404)', async () => {
    expect((await owner.client.get('/admin/kill-switches')).status).toBe(404);
    expect(
      (
        await owner.client.post('/admin/kill-switches', {
          scope: 'SENDING_GLOBAL',
          reason: 'not allowed',
        })
      ).status,
    ).toBe(404);
  });

  it('set, list and clear a workspace switch, with audit rows', async () => {
    const set = await superAdmin.client.post('/admin/kill-switches', {
      scope: 'SENDING_WORKSPACE',
      workspaceId: ws,
      reason: 'integration test',
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body).toMatchObject({ created: true, killSwitch: { scope: 'SENDING_WORKSPACE' } });
    const again = await superAdmin.client.post('/admin/kill-switches', {
      scope: 'SENDING_WORKSPACE',
      workspaceId: ws,
      reason: 'integration test',
    });
    expect(again.body.created).toBe(false);

    // The shell banner sees it.
    const me = await owner.client.get('/auth/me');
    const membership = (
      me.body.memberships as Array<{ workspace: { id: string; sendingPaused?: boolean } }>
    ).find((m) => m.workspace.id === ws);
    expect(membership?.workspace.sendingPaused).toBe(true);

    const bad = await superAdmin.client.post('/admin/kill-switches', {
      scope: 'SENDING_MAILBOX',
      workspaceId: ws,
      reason: 'missing target',
    });
    expect(bad.status).toBe(400);

    const list = await superAdmin.client.get('/admin/kill-switches');
    const listed = (list.body as { data: Array<{ id: string }> }).data.map((k) => k.id);
    expect(listed).toContain(set.body.killSwitch.id);
    const cleared = await superAdmin.client.delete(
      `/admin/kill-switches/${set.body.killSwitch.id}`,
    );
    expect(cleared.status).toBe(200);
    expect(cleared.body.killSwitch.clearedAt).not.toBeNull();
    expect(
      await h.prisma.auditLog.count({
        where: { workspaceId: ws, action: { in: ['killswitch.set', 'killswitch.cleared'] } },
      }),
    ).toBe(2);
  });

  it('suspending a workspace pauses its active campaigns and emails the Owner', async () => {
    const id = await activeCampaign(owner, mailboxId, [], 'Suspend me');
    const res = await superAdmin.client.patch(`/admin/workspaces/${ws}/standing`, {
      standing: 'SUSPENDED',
      reason: 'spam complaints',
    });
    try {
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ previous: 'GOOD', standing: 'SUSPENDED', changed: true });
      expect(res.body.campaignsPaused).toBeGreaterThanOrEqual(1);
      expect(await h.prisma.campaign.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: 'PAUSED',
        pausedReason: 'WORKSPACE_SUSPENDED',
      });
      await h.drainNotifications();
      expect(await h.lastEmail(owner.email, 'workspace.standing_changed')).toBeTruthy();
      // Credit spend is refused while suspended.
      const gen = await owner.client.post(path(`/campaigns/${id}/drafts/generate`), {}, idem());
      expect(gen.status).not.toBe(202);
    } finally {
      await h.prisma.workspace.update({
        where: { id: ws },
        data: { sendingStanding: 'GOOD', standingReason: null },
      });
    }
  });
});
