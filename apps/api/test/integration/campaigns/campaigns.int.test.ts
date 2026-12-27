/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD CAM-01, CAM-02, CAM-03, CAM-06, CAM-07 (P3.2, ADR-0057): create with defaults, autosave
// with If-Match, the sequence builder, sender rules per role, enrollment with every skip reason,
// return to Draft after a config change, archived campaigns, roles and cross-tenant 404s.
import { randomBytes } from 'node:crypto';
import {
  CampaignEnrollmentPageSchema,
  type CampaignSetup,
  CampaignSetupSchema,
  EnrollmentPreviewSchema,
  EnrollmentResultSchema,
} from '@lga/contracts';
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
let profileId: string;
let icpId: string;
let otherIcpId: string;
let draftIcpId: string;
let listId: string;
const c: Record<string, string> = {};
const box: Record<string, string> = {};

const path = (p = '') => `/workspaces/${ws}${p}`;
const idem = () => ({ 'Idempotency-Key': `cmp-${randomBytes(8).toString('hex')}` });
const ifMatch = (etag: string) => ({ 'If-Match': etag });

async function createCampaign(user: TestUser, name = 'Spring outreach') {
  const res = await user.client.post(
    path('/campaigns'),
    { name, businessProfileId: profileId, icpId },
    idem(),
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { setup: CampaignSetupSchema.parse(res.body), etag: res.headers.etag as string };
}

async function etagOf(user: TestUser, campaignId: string): Promise<string> {
  const res = await user.client.get(path(`/campaigns/${campaignId}/setup`));
  expect(res.status).toBe(200);
  return res.headers.etag as string;
}

type StepRow = CampaignSetup['steps'][number];
/** A stored step as a builder input (the request schema is strict). */
const input = (s: StepRow, change: Partial<StepRow> = {}) => {
  const { stepOrder: _o, ...rest } = { ...s, ...change };
  return { ...rest, aiInstructions: rest.aiInstructions ?? undefined };
};

const contactsSource = (keys: string[]) => ({
  source: { kind: 'contacts', contactIds: keys.map((k) => c[k]!) },
});

beforeAll(async () => {
  h = await Harness.create();
  owner = await h.verifiedUser('cmp-owner');
  ws = await h.createWorkspace(owner.client, 'Campaigns Co');
  await h.allowSeats(ws, 10);
  admin = await h.addMember(owner.client, ws, 'ADMIN', 'cmp-admin');
  member = await h.addMember(owner.client, ws, 'MEMBER', 'cmp-member');
  reader = await h.addMember(owner.client, ws, 'READ_ONLY', 'cmp-reader');
  outsider = await h.verifiedUser('cmp-outsider');
  outsiderWs = await h.createWorkspace(outsider.client, 'Outsider Co');

  const p = h.prisma;
  profileId = (
    await p.businessProfile.create({
      data: {
        workspaceId: ws,
        name: 'Cmp Profile',
        websiteUrl: 'https://cmp.test',
        domain: `cmp-${ws.slice(-6)}.test`,
        status: 'READY',
      },
    })
  ).id;
  icpId = (
    await p.icp.create({
      data: { workspaceId: ws, businessProfileId: profileId, name: 'Cmp ICP', status: 'ACTIVE' },
    })
  ).id;
  otherIcpId = (
    await p.icp.create({
      data: { workspaceId: ws, businessProfileId: profileId, name: 'Other ICP', status: 'ACTIVE' },
    })
  ).id;
  draftIcpId = (
    await p.icp.create({
      data: { workspaceId: ws, businessProfileId: profileId, name: 'Draft ICP', status: 'DRAFT' },
    })
  ).id;
  await p.targetSegment.create({
    data: { workspaceId: ws, icpId, name: 'Founders', titleKeywords: ['founder'], seniorities: [] },
  });

  const company = async (domain: string, status: 'ACTIVE' | 'EXCLUDED' = 'ACTIVE') =>
    (await p.company.create({ data: { workspaceId: ws, name: domain, domain, status } })).id;
  const acme = await company('acme.example');
  const excluded = await company('excluded.example', 'EXCLUDED');
  const contact = async (
    key: string,
    data: {
      email?: string | null;
      emailStatus?: 'VALID' | 'INVALID' | 'CATCH_ALL' | 'UNVERIFIED';
      country?: string;
      companyId?: string;
      status?: 'ACTIVE' | 'DO_NOT_CONTACT';
    } = {},
  ) => {
    const email = data.email === undefined ? `${key}@acme.example` : data.email;
    c[key] = (
      await p.contact.create({
        data: {
          workspaceId: ws,
          companyId: data.companyId ?? acme,
          fullName: `${key} Person`,
          title: 'Founder',
          email,
          emailNormalized: email,
          emailStatus: data.emailStatus ?? 'VALID',
          country: data.country ?? 'US',
          status: data.status ?? 'ACTIVE',
          lawfulBasis: 'LEGITIMATE_INTEREST',
          source: 'DISCOVERY',
        },
      })
    ).id;
  };
  await contact('ok1');
  await contact('ok2');
  await contact('nolead');
  await contact('dnc', { status: 'DO_NOT_CONTACT' });
  await contact('excluded', { companyId: excluded });
  await contact('supp');
  await contact('noemail', { email: null });
  await contact('unverified', { emailStatus: 'UNVERIFIED' });
  await contact('invalid', { emailStatus: 'INVALID' });
  await contact('catchall', { emailStatus: 'CATCH_ALL' });
  await contact('disq');
  await contact('de', { country: 'DE' });
  await contact('ca', { country: 'CA' });
  await contact('busy');
  await contact('fresh');
  const lead = async (key: string, tier: 'A' | 'B' | 'C' | null, stage?: 'DISQUALIFIED') =>
    (
      await p.lead.create({
        data: { workspaceId: ws, contactId: c[key]!, icpId, tier, stage: stage ?? 'NEW' },
      })
    ).id;
  const leadOk1 = await lead('ok1', 'A');
  const leadOk2 = await lead('ok2', 'B');
  await lead('disq', 'A', 'DISQUALIFIED');
  await lead('busy', 'A');
  for (const k of ['dnc', 'excluded', 'supp', 'unverified', 'invalid', 'catchall', 'de', 'ca']) {
    await lead(k, 'C');
  }
  listId = (await p.leadList.create({ data: { workspaceId: ws, name: 'Top picks' } })).id;
  await p.leadListMember.createMany({
    data: [leadOk1, leadOk2].map((leadId) => ({ workspaceId: ws, leadListId: listId, leadId })),
  });

  const suppressed = await owner.client.post(path('/suppressions'), {
    email: 'supp@acme.example',
    reason: 'EXISTING_CUSTOMER',
  });
  expect(suppressed.status, JSON.stringify(suppressed.body)).toBe(201);

  const mailbox = async (key: string, ownerUserId: string) => {
    box[key] = (
      await p.inboxConnection.create({
        data: {
          workspaceId: ws,
          ownerUserId,
          provider: 'SMTP_IMAP',
          status: 'CONNECTED',
          emailAddress: `${key}-${ws.slice(-6)}@mail.test`,
          emailNormalized: `${key}-${ws.slice(-6)}@mail.test`,
          dailyLimit: 30,
        },
      })
    ).id;
  };
  await mailbox('owner', owner.id);
  await mailbox('admin', admin.id);
  await mailbox('member', member.id);
});

afterAll(async () => {
  await h?.close();
});

describe('create and autosave (CAM-01, CAM-06)', () => {
  it('creates a Draft with the workspace send window, L1 and the default sequence', async () => {
    const { setup, etag } = await createCampaign(owner);
    expect(etag).toBe(`W/"${setup.rowVersion}"`);
    expect(setup).toMatchObject({
      status: 'DRAFT',
      autonomyLevel: 'L1',
      timezoneMode: 'RECIPIENT',
      icp: { id: icpId, status: 'ACTIVE' },
      businessProfile: { id: profileId },
      mailboxes: [],
      enrollments: { total: 0 },
      editable: { settings: true, basics: true, config: true, addLeads: true, removeLeads: true },
      createdByUserId: owner.id,
    });
    expect(setup.allowedAutonomy).toEqual(['L0', 'L1']);
    expect(setup.sendWindow.days.length).toBeGreaterThan(0);
    expect(setup.steps.map((s) => [s.intent, s.delayDays, s.threadMode])).toEqual([
      ['INTRO', 0, 'NEW_THREAD'],
      ['FOLLOW_UP', 3, 'REPLY_IN_THREAD'],
      ['VALUE_ADD', 4, 'REPLY_IN_THREAD'],
      ['BREAKUP', 5, 'REPLY_IN_THREAD'],
    ]);
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId: ws, action: 'campaign.created', targetId: setup.id },
    });
    expect(audit).not.toBeNull();
  });

  it('refuses an inactive ICP or another business profile (400)', async () => {
    const res = await owner.client.post(
      path('/campaigns'),
      { name: 'Bad', businessProfileId: profileId, icpId: draftIcpId },
      idem(),
    );
    expect(res.status).toBe(400);
    expect(res.body.errors[0].pointer).toBe('/icpId');
  });

  it('autosaves with If-Match: 428 without it, 412 when stale, new ETag after', async () => {
    const { setup, etag } = await createCampaign(owner, 'Autosave');
    const url = path(`/campaigns/${setup.id}`);
    expect((await owner.client.patch(url, { name: 'X' })).status).toBe(428);
    const ok = await owner.client.patch(
      url,
      {
        name: 'Autosaved',
        timezoneMode: 'FIXED',
        timezone: 'Europe/London',
        sendWindow: { days: [1, 2, 3], start: '08:30', end: '16:00' },
        dailyCap: 40,
        allowCatchAll: true,
      },
      ifMatch(etag),
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.headers.etag).not.toBe(etag);
    expect(ok.body).toMatchObject({
      name: 'Autosaved',
      timezoneMode: 'FIXED',
      timezone: 'Europe/London',
      sendWindow: { days: [1, 2, 3], start: '08:30', end: '16:00' },
      dailyCap: 40,
      allowCatchAll: true,
    });
    expect((await owner.client.patch(url, { name: 'Late' }, ifMatch(etag))).status).toBe(412);
  });

  it('validates schedule and autonomy (FIXED needs a zone, past start, plan autonomy)', async () => {
    const { setup } = await createCampaign(owner, 'Validation');
    const url = path(`/campaigns/${setup.id}`);
    const fixed = await owner.client.patch(
      url,
      { timezoneMode: 'FIXED' },
      ifMatch(await etagOf(owner, setup.id)),
    );
    expect(fixed.status).toBe(400);
    const past = await owner.client.patch(
      url,
      { startAt: new Date(Date.now() - 60_000).toISOString() },
      ifMatch(await etagOf(owner, setup.id)),
    );
    expect(past.status).toBe(400);
    const autonomy = await owner.client.patch(
      url,
      { autonomyLevel: 'L3' },
      ifMatch(await etagOf(owner, setup.id)),
    );
    expect(autonomy.status).toBe(422);
    expect(autonomy.body.reason).toBe('AUTONOMY_NOT_IN_PLAN');
    expect((await owner.client.patch(url, {}, ifMatch(await etagOf(owner, setup.id)))).status).toBe(
      400,
    );
  });
});

describe('sequence builder (CAM-03)', () => {
  it('reorders, edits, adds and removes steps, keeping ids of kept steps', async () => {
    const { setup, etag } = await createCampaign(owner, 'Sequence');
    const [intro, follow, , breakup] = setup.steps;
    const res = await owner.client.put(
      path(`/campaigns/${setup.id}/steps`),
      {
        steps: [
          input(intro!, { aiInstructions: 'Mention their hiring' }),
          input(breakup!, { delayDays: 7 }),
          input(follow!, { businessDaysOnly: false }),
          {
            type: 'EMAIL',
            intent: 'SOCIAL_PROOF',
            delayDays: 2,
            businessDaysOnly: true,
            threadMode: 'NEW_THREAD',
          },
        ],
      },
      ifMatch(etag),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = CampaignSetupSchema.parse(res.body);
    expect(after.steps.map((s) => s.id).slice(0, 3)).toEqual([intro!.id, breakup!.id, follow!.id]);
    expect(after.steps.map((s) => s.stepOrder)).toEqual([1, 2, 3, 4]);
    expect(after.steps[0]!.aiInstructions).toBe('Mention their hiring');
    expect(after.steps[1]!.delayDays).toBe(7);
    expect(after.steps[3]!.intent).toBe('SOCIAL_PROOF');
    expect(after.rowVersion).toBeGreaterThan(setup.rowVersion);
  });

  it('rejects 7 steps, a first step that replies or waits, and unknown step ids (400)', async () => {
    const { setup } = await createCampaign(owner, 'Sequence rules');
    const step = {
      type: 'EMAIL',
      intent: 'FOLLOW_UP',
      delayDays: 2,
      businessDaysOnly: true,
      threadMode: 'REPLY_IN_THREAD',
    };
    const first = { ...step, intent: 'INTRO', delayDays: 0, threadMode: 'NEW_THREAD' };
    const url = path(`/campaigns/${setup.id}/steps`);
    const put = async (steps: unknown[]) =>
      owner.client.put(url, { steps }, ifMatch(await etagOf(owner, setup.id)));
    expect((await put([first, ...Array(6).fill(step)])).status).toBe(400);
    expect((await put([{ ...first, threadMode: 'REPLY_IN_THREAD' }])).status).toBe(400);
    expect((await put([{ ...first, delayDays: 2 }])).status).toBe(400);
    expect((await put([first, { ...step, id: setup.id }])).status).toBe(400);
    expect((await put([first, step])).status).toBe(200);
  });
});

describe('senders (CAM-07)', () => {
  it('a Member may add only their own mailbox; an Admin may add anyone’s', async () => {
    const { setup, etag } = await createCampaign(member, 'Member senders');
    const url = path(`/campaigns/${setup.id}`);
    const other = await member.client.patch(
      url,
      { mailboxes: [{ inboxConnectionId: box.owner, weight: 1 }] },
      ifMatch(etag),
    );
    expect(other.status).toBe(422);
    expect(other.body.reason).toBe('MAILBOX_NOT_ALLOWED');
    const own = await member.client.patch(
      url,
      { mailboxes: [{ inboxConnectionId: box.member, weight: 2 }] },
      ifMatch(etag),
    );
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.mailboxes).toMatchObject([
      { inboxConnectionId: box.member, weight: 2, status: 'CONNECTED' },
    ]);
    expect(own.body.dailyCapacity).toBeGreaterThan(0);

    const byAdmin = await admin.client.patch(
      url,
      {
        mailboxes: [
          { inboxConnectionId: box.member, weight: 2 },
          { inboxConnectionId: box.owner, weight: 1 },
        ],
      },
      ifMatch(own.headers.etag as string),
    );
    expect(byAdmin.status, JSON.stringify(byAdmin.body)).toBe(200);
    expect(byAdmin.body.mailboxes).toHaveLength(2);
    // The Member may keep a colleague's mailbox an Admin added, and change its weight.
    const keep = await member.client.patch(
      url,
      {
        mailboxes: [
          { inboxConnectionId: box.member, weight: 2 },
          { inboxConnectionId: box.owner, weight: 3 },
        ],
      },
      ifMatch(byAdmin.headers.etag as string),
    );
    expect(keep.status, JSON.stringify(keep.body)).toBe(200);
  });

  it('refuses a mailbox of another workspace (422)', async () => {
    const foreign = await h.prisma.inboxConnection.create({
      data: {
        workspaceId: outsiderWs,
        ownerUserId: outsider.id,
        provider: 'SMTP_IMAP',
        emailAddress: `x-${outsiderWs.slice(-6)}@mail.test`,
        emailNormalized: `x-${outsiderWs.slice(-6)}@mail.test`,
      },
    });
    const { setup, etag } = await createCampaign(owner, 'Foreign sender');
    const res = await owner.client.patch(
      path(`/campaigns/${setup.id}`),
      { mailboxes: [{ inboxConnectionId: foreign.id, weight: 1 }] },
      ifMatch(etag),
    );
    expect(res.status).toBe(422);
  });
});

describe('enrollment (CAM-02)', () => {
  let campaignId: string;
  const all = [
    'ok1',
    'ok2',
    'nolead',
    'dnc',
    'excluded',
    'supp',
    'noemail',
    'unverified',
    'invalid',
    'catchall',
    'disq',
    'de',
    'ca',
    'busy',
  ];

  beforeAll(async () => {
    // `busy` is waiting in another Draft: a draft reserves its leads (owner decision 2026-12-07).
    const other = await createCampaign(admin, 'Holds busy');
    const res = await admin.client.post(
      path(`/campaigns/${other.setup.id}/enrollments`),
      contactsSource(['busy']),
      idem(),
    );
    expect(res.body).toMatchObject({ enrolled: 1 });
    campaignId = (await createCampaign(owner, 'Enrollment')).setup.id;
  });

  it('previews counts by reason without writing anything', async () => {
    const res = await owner.client.post(
      path(`/campaigns/${campaignId}/enrollments/preview`),
      contactsSource(all),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(EnrollmentPreviewSchema.parse(res.body)).toEqual({
      total: 14,
      eligible: 3,
      truncated: false,
      skipped: {
        CONTACT_UNAVAILABLE: 1,
        COMPANY_EXCLUDED: 1,
        SUPPRESSED: 1,
        NO_EMAIL: 1,
        NOT_VERIFIED: 1,
        EMAIL_NOT_VALID: 2,
        DISQUALIFIED: 1,
        COUNTRY_BLOCKED: 1,
        COUNTRY_NEEDS_ATTESTATION: 1,
        IN_ANOTHER_CAMPAIGN: 1,
      },
    });
    expect(await h.prisma.campaignRecipient.count({ where: { campaignId } })).toBe(0);
  });

  it('enrolls the eligible leads, creating a lead where the ICP has none', async () => {
    const res = await member.client.post(
      path(`/campaigns/${campaignId}/enrollments`),
      contactsSource(all),
      idem(),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const result = EnrollmentResultSchema.parse(res.body);
    expect(result).toMatchObject({ enrolled: 3, leadsCreated: 1, truncated: false });
    expect(result.skipped.IN_ANOTHER_CAMPAIGN).toBe(1);
    const created = await h.prisma.lead.findFirst({ where: { contactId: c.nolead, icpId } });
    expect(created).not.toBeNull();
    const rows = await h.prisma.campaignRecipient.findMany({ where: { campaignId } });
    expect(rows.every((r) => r.status === 'PENDING' && r.inboxConnectionId === null)).toBe(true);

    const again = await owner.client.post(
      path(`/campaigns/${campaignId}/enrollments`),
      contactsSource(['ok1', 'ok2']),
      idem(),
    );
    expect(again.body).toMatchObject({ enrolled: 0, skipped: { ALREADY_ENROLLED: 2 } });
  });

  it('enrolls from a lead list and by tier', async () => {
    const byList = (await createCampaign(owner, 'From list')).setup.id;
    const list = await owner.client.post(path(`/campaigns/${byList}/enrollments/preview`), {
      source: { kind: 'list', leadListId: listId },
    });
    expect(list.body).toMatchObject({ total: 2, eligible: 0, skipped: { IN_ANOTHER_CAMPAIGN: 2 } });
    const tiers = await owner.client.post(path(`/campaigns/${byList}/enrollments/preview`), {
      source: { kind: 'tiers', tiers: ['A'] },
    });
    // A-tier: ok1 (taken), disq, busy (taken).
    expect(tiers.body).toMatchObject({
      total: 3,
      eligible: 0,
      skipped: { IN_ANOTHER_CAMPAIGN: 2, DISQUALIFIED: 1 },
    });
    const missing = await owner.client.post(path(`/campaigns/${byList}/enrollments/preview`), {
      source: { kind: 'list', leadListId: icpId },
    });
    expect(missing.status).toBe(404);
  });

  it('accepts catch-all addresses once the campaign allows them', async () => {
    const { setup, etag } = await createCampaign(owner, 'Catch-all');
    await owner.client.patch(
      path(`/campaigns/${setup.id}`),
      { allowCatchAll: true },
      ifMatch(etag),
    );
    const res = await owner.client.post(
      path(`/campaigns/${setup.id}/enrollments/preview`),
      contactsSource(['catchall', 'invalid']),
    );
    expect(res.body).toMatchObject({ eligible: 1, skipped: { EMAIL_NOT_VALID: 1 } });
  });

  it('lists enrollments newest first with cursor pages, and removes never-contacted leads', async () => {
    const first = await reader.client.get(path(`/campaigns/${campaignId}/enrollments?limit=2`));
    expect(first.status).toBe(200);
    const page = CampaignEnrollmentPageSchema.parse(first.body);
    expect(page.data).toHaveLength(2);
    expect(page.nextCursor).not.toBeNull();
    const second = CampaignEnrollmentPageSchema.parse(
      (
        await reader.client.get(
          path(
            `/campaigns/${campaignId}/enrollments?limit=2&cursor=${encodeURIComponent(page.nextCursor!)}`,
          ),
        )
      ).body,
    );
    expect(second.data).toHaveLength(1);
    expect(second.nextCursor).toBeNull();

    const target = page.data[0]!.id;
    const removed = await member.client.post(path(`/campaigns/${campaignId}/enrollments/remove`), {
      enrollmentIds: [target],
    });
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ removed: 1 });
    const setup = await owner.client.get(path(`/campaigns/${campaignId}/setup`));
    expect(setup.body.enrollments).toMatchObject({ total: 2, byStatus: { PENDING: 2 } });
  });

  it('refuses a change of ICP lineage while leads are enrolled (409)', async () => {
    const res = await owner.client.patch(
      path(`/campaigns/${campaignId}`),
      { icpId: otherIcpId },
      ifMatch(await etagOf(owner, campaignId)),
    );
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe('HAS_ENROLLMENTS');
  });
});

describe('state rules (ARCHITECTURE §7.6, APR-04 AC3)', () => {
  it('a sequence change on a submitted campaign returns it to Draft and cancels the approval', async () => {
    const { setup } = await createCampaign(owner, 'Submitted');
    await h.prisma.campaign.update({
      where: { id: setup.id },
      data: { status: 'PENDING_APPROVAL' },
    });
    const approval = await h.prisma.campaignApproval.create({
      data: {
        workspaceId: ws,
        campaignId: setup.id,
        requestedByUserId: member.id,
        configHash: 'x',
      },
    });
    // A settings change keeps the request.
    const named = await owner.client.patch(
      path(`/campaigns/${setup.id}`),
      { name: 'Renamed' },
      ifMatch(await etagOf(owner, setup.id)),
    );
    expect(named.body.status).toBe('PENDING_APPROVAL');
    // Basics are locked once submitted.
    const basics = await owner.client.patch(
      path(`/campaigns/${setup.id}`),
      { offeringId: null },
      ifMatch(named.headers.etag as string),
    );
    expect(basics.status).toBe(409);
    expect(basics.body.reason).toBe('CAMPAIGN_NOT_EDITABLE');

    const steps = setup.steps.slice(0, 2).map((s) => input(s));
    const res = await owner.client.put(
      path(`/campaigns/${setup.id}/steps`),
      { steps },
      ifMatch(named.headers.etag as string),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('DRAFT');
    expect(
      (await h.prisma.campaignApproval.findUniqueOrThrow({ where: { id: approval.id } })).status,
    ).toBe('CANCELED');
    expect(
      await h.prisma.auditLog.count({
        where: { workspaceId: ws, action: 'campaign.returned_to_draft', targetId: setup.id },
      }),
    ).toBe(1);
  });

  it('new senders or new leads on a scheduled campaign return it to Draft', async () => {
    const { setup } = await createCampaign(owner, 'Scheduled');
    const schedule = () =>
      h.prisma.campaign.update({
        where: { id: setup.id },
        data: { status: 'SCHEDULED', approvedAt: new Date(), approvedByUserId: admin.id },
      });
    await schedule();
    const senders = await owner.client.patch(
      path(`/campaigns/${setup.id}`),
      { mailboxes: [{ inboxConnectionId: box.owner, weight: 1 }] },
      ifMatch(await etagOf(owner, setup.id)),
    );
    expect(senders.status, JSON.stringify(senders.body)).toBe(200);
    expect(senders.body.status).toBe('DRAFT');
    const row = await h.prisma.campaign.findUniqueOrThrow({ where: { id: setup.id } });
    expect(row.approvedAt).toBeNull();

    await schedule();
    // Nothing eligible: nothing changes, still scheduled.
    const none = await owner.client.post(
      path(`/campaigns/${setup.id}/enrollments`),
      contactsSource(['catchall']),
      idem(),
    );
    expect(none.body).toMatchObject({ enrolled: 0 });
    expect((await h.prisma.campaign.findUniqueOrThrow({ where: { id: setup.id } })).status).toBe(
      'SCHEDULED',
    );
    const added = await owner.client.post(
      path(`/campaigns/${setup.id}/enrollments`),
      contactsSource(['fresh']),
      idem(),
    );
    expect(added.body).toMatchObject({ enrolled: 1, leadsCreated: 1 });
    expect((await h.prisma.campaign.findUniqueOrThrow({ where: { id: setup.id } })).status).toBe(
      'DRAFT',
    );
  });

  it('archives a Draft (409 afterwards for edits and enrollment) and frees its leads', async () => {
    const { setup, etag } = await createCampaign(owner, 'To archive');
    const allow = await owner.client.patch(
      path(`/campaigns/${setup.id}`),
      { allowCatchAll: true },
      ifMatch(etag),
    );
    const enrolled = await owner.client.post(
      path(`/campaigns/${setup.id}/enrollments`),
      contactsSource(['catchall']),
      idem(),
    );
    expect(enrolled.body).toMatchObject({ enrolled: 1 });
    const archived = await owner.client.post(
      path(`/campaigns/${setup.id}/archive`),
      {},
      ifMatch(await etagOf(owner, setup.id)),
    );
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    expect(archived.body).toMatchObject({
      status: 'ARCHIVED',
      editable: { settings: false, addLeads: false },
    });
    expect(allow.status).toBe(200);
    const rows = await h.prisma.campaignRecipient.findMany({ where: { campaignId: setup.id } });
    expect(rows.map((r) => [r.status, r.stopReason])).toEqual([['STOPPED', 'campaign_archived']]);

    // It leaves the sidebar but stays in "All campaigns".
    const projects = (await owner.client.get(path('/projects'))).body as {
      data: { campaigns: { id: string }[] }[];
    };
    expect(projects.data.flatMap((p) => p.campaigns.map((c) => c.id))).not.toContain(setup.id);
    const list = (await owner.client.get(path('/campaigns?status=ARCHIVED'))).body as {
      data: { id: string }[];
    };
    expect(list.data.map((c) => c.id)).toContain(setup.id);

    const etag2 = archived.headers.etag as string;
    const patch = await owner.client.patch(
      path(`/campaigns/${setup.id}`),
      { name: 'Nope' },
      ifMatch(etag2),
    );
    expect(patch.status).toBe(409);
    expect(patch.body.reason).toBe('CAMPAIGN_NOT_EDITABLE');
    expect(
      (
        await owner.client.post(
          path(`/campaigns/${setup.id}/enrollments`),
          contactsSource(['ok1']),
          idem(),
        )
      ).status,
    ).toBe(409);
    expect(
      (await owner.client.post(path(`/campaigns/${setup.id}/archive`), {}, ifMatch(etag2))).status,
    ).toBe(409);
  });
});

describe('roles and tenancy', () => {
  let campaignId: string;
  let enrollmentId: string;

  beforeAll(async () => {
    campaignId = (await createCampaign(admin, 'Tenancy')).setup.id;
    const rec = await h.prisma.campaignRecipient.findFirstOrThrow({
      where: { workspaceId: ws, status: 'PENDING' },
    });
    enrollmentId = rec.id;
  });

  it('Owner, Admin and Member create campaigns; Read-only gets 403 on every write', async () => {
    for (const user of [owner, admin, member]) await createCampaign(user, 'Role check');
    const etag = await etagOf(reader, campaignId);
    const base = `/campaigns/${campaignId}`;
    const writes = [
      reader.client.post(
        path('/campaigns'),
        { name: 'R', businessProfileId: profileId, icpId },
        idem(),
      ),
      reader.client.patch(path(base), { name: 'R' }, ifMatch(etag)),
      reader.client.post(path(`${base}/archive`), {}, ifMatch(etag)),
      reader.client.put(path(`${base}/steps`), { steps: [] }, ifMatch(etag)),
      reader.client.post(path(`${base}/enrollments/preview`), contactsSource(['ok1'])),
      reader.client.post(path(`${base}/enrollments`), contactsSource(['ok1']), idem()),
      reader.client.post(path(`${base}/enrollments/remove`), { enrollmentIds: [enrollmentId] }),
    ];
    for (const res of await Promise.all(writes)) expect(res.status).toBe(403);
    expect((await reader.client.get(path(`${base}/setup`))).status).toBe(200);
    expect((await reader.client.get(path(`${base}/enrollments`))).status).toBe(200);
  });

  it('another workspace gets 404 on every route and cannot touch the campaign', async () => {
    const other = (p: string) => `/workspaces/${outsiderWs}/campaigns/${campaignId}${p}`;
    const etag = await etagOf(owner, campaignId);
    const before = await h.prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } });
    const calls = [
      outsider.client.get(other('/setup')),
      outsider.client.get(other('/enrollments')),
      outsider.client.patch(other(''), { name: 'Hijack' }, ifMatch(etag)),
      outsider.client.post(other('/archive'), {}, ifMatch(etag)),
      outsider.client.put(
        other('/steps'),
        {
          steps: [
            {
              type: 'EMAIL',
              intent: 'INTRO',
              delayDays: 0,
              businessDaysOnly: true,
              threadMode: 'NEW_THREAD',
            },
          ],
        },
        ifMatch(etag),
      ),
      outsider.client.post(other('/enrollments/preview'), contactsSource(['ok1'])),
      outsider.client.post(other('/enrollments'), contactsSource(['ok1']), idem()),
      outsider.client.post(other('/enrollments/remove'), { enrollmentIds: [enrollmentId] }),
    ];
    for (const res of await Promise.all(calls)) expect(res.status).toBe(404);
    // The outsider cannot reach workspace A's routes at all.
    expect((await outsider.client.get(path(`/campaigns/${campaignId}/setup`))).status).toBe(404);
    // A campaign in workspace B cannot use workspace A's business profile or ICP.
    const create = await outsider.client.post(
      `/workspaces/${outsiderWs}/campaigns`,
      { name: 'Borrowed', businessProfileId: profileId, icpId },
      idem(),
    );
    expect(create.status).toBe(400);
    const after = await h.prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } });
    expect(after.rowVersion).toBe(before.rowVersion);
    expect(after.name).toBe('Tenancy');
    expect(await h.prisma.campaignRecipient.count({ where: { id: enrollmentId } })).toBe(1);
  });
});
