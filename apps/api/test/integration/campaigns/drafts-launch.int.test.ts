/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD CAM-04, CAM-05, APR-01 to APR-04 (P3.3, ADR-0017, ADR-0058): generating drafts, the review
// queue (edit, approve, bulk approve, regenerate, reject), the Member draft rule, launch checks,
// a Member cannot launch while approval is ON, submit → approve / reject, self-approval refused,
// stale approvals, the active-campaign limit, roles and cross-tenant 404s.
import { randomBytes } from 'node:crypto';
import {
  ApprovalPageSchema,
  BulkApproveResultSchema,
  CampaignSetupSchema,
  DraftDetailSchema,
  DraftPageSchema,
  DraftSummarySchema,
  GenerateDraftsResultSchema,
  JOB_NAMES,
  LaunchChecksSchema,
  LaunchResultSchema,
  QUEUE_NAMES,
} from '@lga/contracts';
import { CAMPAIGN_SLOT_WHERE, QueueRegistry } from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let ws: string;
let profileId: string;
let icpId: string;
const c: Record<string, string> = {};
const box: Record<string, string> = {};

const path = (p = '') => `/workspaces/${ws}${p}`;
const idem = () => ({ 'Idempotency-Key': `drf-${randomBytes(8).toString('hex')}` });
const ifMatch = (etag: string) => ({ 'If-Match': etag });
/** The check ids of a 422 LAUNCH_CHECKS_FAILED problem body. */
const checkIds = (body: unknown) =>
  (body as { checks: Array<{ id: string }> }).checks.map((x) => x.id);

const CLEAN_BODY = (name: string) =>
  `Hi ${name},\n\nWe help support teams answer tickets faster.\n\nWould a short call next week make sense?\n\nSam`;

async function etagOf(user: TestUser, campaignId: string): Promise<string> {
  const res = await user.client.get(path(`/campaigns/${campaignId}/setup`));
  expect(res.status).toBe(200);
  return res.headers.etag as string;
}

/** A Draft campaign with the user's own mailbox and the given leads enrolled. */
async function campaignWith(user: TestUser, mailbox: string, leads: string[], name: string) {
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
  const enrolled = await user.client.post(
    path(`/campaigns/${id}/enrollments`),
    { source: { kind: 'contacts', contactIds: leads.map((k) => c[k]!) } },
    idem(),
  );
  expect(enrolled.status, JSON.stringify(enrolled.body)).toBe(200);
  expect(enrolled.body.enrolled).toBe(leads.length);
  return id;
}

/** What the worker does (tested in apps/worker): store each pending draft for review. */
async function simulateGeneration(campaignId: string, blockingFor: string[] = []) {
  const drafts = await h.prisma.messageDraft.findMany({
    where: { workspaceId: ws, status: 'PENDING_GENERATION', recipient: { campaignId } },
    select: {
      id: true,
      recipient: { select: { contact: { select: { id: true, firstName: true } } } },
    },
  });
  for (const d of drafts) {
    const blocked = blockingFor.includes(d.recipient.contact.id);
    await h.prisma.messageDraft.update({
      where: { id: d.id },
      data: {
        status: 'NEEDS_REVIEW',
        subject: 'Faster replies for your team',
        bodyText: blocked
          ? 'Hi {{firstName}}, we cut costs by 80%.\n\nSam'
          : CLEAN_BODY(d.recipient.contact.firstName ?? 'there'),
        hasBlockingIssues: blocked,
        lintWarnings: blocked
          ? [{ code: 'PLACEHOLDER', severity: 'BLOCK', message: 'Placeholder left in the text.' }]
          : [],
      },
    });
  }
  return drafts.map((d) => d.id);
}

async function generateAndStore(user: TestUser, campaignId: string, blockingFor: string[] = []) {
  const res = await user.client.post(path(`/campaigns/${campaignId}/drafts/generate`), {}, idem());
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  return simulateGeneration(campaignId, blockingFor);
}

/** A campaign with every check green: footer set, one lead, its first email approved. */
async function readyCampaign(user: TestUser, mailbox: string, lead: string, name: string) {
  const id = await campaignWith(user, mailbox, [lead], name);
  const [draft] = await generateAndStore(user, id);
  const ok = await admin.client.post(
    path(`/drafts/${draft}/approve`),
    {},
    ifMatch(await draftEtag(admin, draft!)),
  );
  expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  return id;
}

async function draftEtag(user: TestUser, draftId: string) {
  const res = await user.client.get(path(`/drafts/${draftId}`));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.headers.etag as string;
}

async function setFooter(complete: boolean) {
  if (complete) {
    await h.prisma.workspace.update({
      where: { id: ws },
      data: {
        physicalAddress: { line1: '1 Market St', city: 'London', country: 'GB' },
        privacyNoticeUrl: 'https://drafts.example/privacy',
      },
    });
  } else {
    await h.prisma
      .$executeRaw`UPDATE workspaces SET physical_address = NULL, privacy_notice_url = NULL WHERE id = ${ws}::uuid`;
  }
}

async function setApprovalRequired(on: boolean) {
  const current = await owner.client.get(path());
  const res = await owner.client.patch(
    path(),
    { launchRequiresApproval: on },
    ifMatch(current.headers.etag as string),
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function notifyJobs(template: string, campaignId: string) {
  const jobs = await h.app.get(QueueRegistry).get(QUEUE_NAMES.notifications).getJobs(['waiting']);
  return jobs.filter((j) => {
    const data = j.data as { args?: { template?: string; campaignId?: string } };
    return (
      j.name === JOB_NAMES.notifyEmail &&
      data.args?.template === template &&
      data.args.campaignId === campaignId
    );
  });
}

beforeAll(async () => {
  h = await Harness.create();
  owner = await h.verifiedUser('drf-owner');
  ws = await h.createWorkspace(owner.client, 'Drafts Co');
  await h.allowSeats(ws, 10);
  admin = await h.addMember(owner.client, ws, 'ADMIN', 'drf-admin');
  member = await h.addMember(owner.client, ws, 'MEMBER', 'drf-member');
  reader = await h.addMember(owner.client, ws, 'READ_ONLY', 'drf-reader');
  outsider = await h.verifiedUser('drf-outsider');
  await h.createWorkspace(outsider.client, 'Outsider Co');
  // Five active campaigns (Starter), so the flows below don't hit the plan limit until we ask.
  await h.prisma.workspace.update({ where: { id: ws }, data: { planKey: 'starter' } });

  const p = h.prisma;
  profileId = (
    await p.businessProfile.create({
      data: {
        workspaceId: ws,
        name: 'Drafts Profile',
        websiteUrl: 'https://drafts.example',
        domain: `drafts-${ws.slice(-6)}.example`,
        status: 'READY',
      },
    })
  ).id;
  icpId = (
    await p.icp.create({
      data: { workspaceId: ws, businessProfileId: profileId, name: 'Drafts ICP', status: 'ACTIVE' },
    })
  ).id;
  const company = (
    await p.company.create({ data: { workspaceId: ws, name: 'Acme', domain: 'acme-drf.example' } })
  ).id;
  for (let i = 1; i <= 18; i++) {
    const key = `l${i}`;
    const email = `${key}@acme-drf.example`;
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
  const mailbox = async (key: string, ownerUserId: string) => {
    box[key] = (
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
  };
  await mailbox('owner', owner.id);
  await mailbox('admin', admin.id);
  await mailbox('member', member.id);
});

afterAll(async () => {
  await h?.close();
});

describe('generate drafts (CAM-04)', () => {
  it('queues one draft per enrolled lead, then nothing for leads that already have one', async () => {
    const id = await campaignWith(member, box.member!, ['l1', 'l2'], 'Gen');
    const res = await member.client.post(path(`/campaigns/${id}/drafts/generate`), {}, idem());
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(GenerateDraftsResultSchema.parse(res.body)).toEqual({
      queued: 2,
      alreadyLive: 0,
      credits: 2,
    });
    const jobs = await h.app.get(QueueRegistry).get(QUEUE_NAMES.ai).getJobs(['waiting', 'delayed']);
    const drafts = await h.prisma.messageDraft.findMany({
      where: { workspaceId: ws, recipient: { campaignId: id } },
    });
    expect(drafts.every((d) => d.status === 'PENDING_GENERATION' && d.origin === 'AI')).toBe(true);
    for (const d of drafts) {
      const job = jobs.find((j) => j.id === `draft_${d.id}`);
      expect(job?.name).toBe(JOB_NAMES.draftGenerate);
      // Ids only (AGENTS.md rule 6).
      expect(JSON.stringify(job?.data)).not.toContain('@');
    }
    const again = await member.client.post(path(`/campaigns/${id}/drafts/generate`), {}, idem());
    expect(again.body).toMatchObject({ queued: 0, alreadyLive: 2 });

    const summary = await member.client.get(path(`/campaigns/${id}/drafts/summary`));
    expect(DraftSummarySchema.parse(summary.body)).toMatchObject({
      total: 2,
      byStatus: { PENDING_GENERATION: 2 },
      toGenerate: 0,
      creditsPerDraft: 1,
      firstDayVolume: 2,
      step1Approved: 0,
      generationPaused: null,
    });
  });

  it('L0 needs templates (422); read-only members cannot generate (403)', async () => {
    const id = await campaignWith(owner, box.owner!, ['l3'], 'Manual');
    const res = await owner.client.patch(
      path(`/campaigns/${id}`),
      { autonomyLevel: 'L0' },
      ifMatch(await etagOf(owner, id)),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const gen = await owner.client.post(path(`/campaigns/${id}/drafts/generate`), {}, idem());
    expect(gen.status).toBe(422);
    expect(gen.body.reason).toBe('TEMPLATE_MISSING');
    const denied = await reader.client.post(path(`/campaigns/${id}/drafts/generate`), {}, idem());
    expect(denied.status).toBe(403);
  });
});

describe('review queue (APR-01, APR-02, CAM-05)', () => {
  let campaignId: string;
  /** The three clean drafts, then the blocked one. */
  let drafts: string[];
  let blockedId: string;

  beforeAll(async () => {
    campaignId = await campaignWith(member, box.member!, ['l4', 'l5', 'l6', 'l7'], 'Review');
    const all = await generateAndStore(member, campaignId, [c.l7!]);
    blockedId = (
      await h.prisma.messageDraft.findFirstOrThrow({
        where: { workspaceId: ws, hasBlockingIssues: true, recipient: { campaignId } },
      })
    ).id;
    drafts = [...all.filter((id) => id !== blockedId), blockedId];
  });

  it('lists drafts needing review with filters, and a detail with an ETag', async () => {
    const list = await member.client.get(path(`/campaigns/${campaignId}/drafts`));
    expect(list.status).toBe(200);
    const page = DraftPageSchema.parse(list.body);
    expect(page.data).toHaveLength(4);
    const blocking = await member.client.get(
      path(`/campaigns/${campaignId}/drafts?issues=blocking`),
    );
    expect(blocking.body.data).toHaveLength(1);
    expect(blocking.body.data[0]).toMatchObject({ hasBlockingIssues: true, blockingCount: 1 });
    const detail = await member.client.get(path(`/drafts/${drafts[0]}`));
    expect(DraftDetailSchema.parse(detail.body).campaign.id).toBe(campaignId);
    expect(detail.headers.etag).toMatch(/^W\/"\d+"$/);
  });

  it('refuses approval while the email footer is incomplete (FOOTER_INCOMPLETE)', async () => {
    await setFooter(false);
    const id = drafts[0]!;
    const res = await member.client.post(
      path(`/drafts/${id}/approve`),
      {},
      ifMatch(await draftEtag(member, id)),
    );
    expect(res.status).toBe(422);
    expect(res.body.reason).toBe('FOOTER_INCOMPLETE');
    await setFooter(true);
  });

  it('a Member approves drafts of their own campaign, not of others (NOT_CAMPAIGN_OWNER)', async () => {
    const id = drafts[0]!;
    const ok = await member.client.post(
      path(`/drafts/${id}/approve`),
      {},
      ifMatch(await draftEtag(member, id)),
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({ status: 'APPROVED', approvedBy: { id: member.id } });
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId: ws, action: 'draft.approved', targetId: id },
    });
    expect(audit).not.toBeNull();

    const ownersCampaign = await campaignWith(owner, box.owner!, ['l8'], 'Owner review');
    const [ownerDraft] = await generateAndStore(owner, ownersCampaign);
    const denied = await member.client.post(
      path(`/drafts/${ownerDraft}/approve`),
      {},
      ifMatch(await draftEtag(member, ownerDraft!)),
    );
    expect(denied.status).toBe(403);
    expect(denied.body.reason).toBe('NOT_CAMPAIGN_OWNER');
    const byAdmin = await admin.client.post(
      path(`/drafts/${ownerDraft}/approve`),
      {},
      ifMatch(await draftEtag(admin, ownerDraft!)),
    );
    expect(byAdmin.status).toBe(200);
    // A stale ETag is refused.
    const stale = await admin.client.post(
      path(`/drafts/${ownerDraft}/approve`),
      {},
      ifMatch('W/"1"'),
    );
    expect([409, 412]).toContain(stale.status);
  });

  it('a draft with a blocking issue cannot be approved until edited; the edit is re-linted', async () => {
    const refused = await member.client.post(
      path(`/drafts/${blockedId}/approve`),
      {},
      ifMatch(await draftEtag(member, blockedId)),
    );
    expect(refused.status).toBe(422);
    expect(refused.body.reason).toBe('BLOCKING_ISSUES');

    // Still blocking: an unknown placeholder and an unsupported number.
    const stillBad = await member.client.patch(
      path(`/drafts/${blockedId}`),
      {
        subject: 'Hello',
        bodyText: 'Hi {{firstName}}, we cut costs by 80%.\n\nSam',
        approve: true,
      },
      ifMatch(await draftEtag(member, blockedId)),
    );
    expect(stillBad.status).toBe(422);
    expect(stillBad.body.issues).toEqual(expect.arrayContaining(['PLACEHOLDER']));

    const saved = await member.client.patch(
      path(`/drafts/${blockedId}`),
      { subject: 'Hello Lead7', bodyText: CLEAN_BODY('Lead7'), approve: true },
      ifMatch(await draftEtag(member, blockedId)),
    );
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body).toMatchObject({
      status: 'APPROVED',
      hasBlockingIssues: false,
      editedBy: { id: member.id },
      approvedBy: { id: member.id },
    });
  });

  it('bulk approve skips blocked, decided and unknown drafts', async () => {
    const blocked = drafts[3]!;
    await h.prisma.messageDraft.update({
      where: { id: drafts[1]! },
      data: { hasBlockingIssues: true },
    });
    const missing = '0190d6c5-0000-7000-8000-000000000000';
    const res = await member.client.post(path('/drafts/bulk-approve'), {
      ids: [drafts[0]!, drafts[1]!, drafts[2]!, blocked, missing],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const result = BulkApproveResultSchema.parse(res.body);
    expect(result.approved).toBe(1);
    expect(Object.fromEntries(result.skipped.map((s) => [s.id, s.reason]))).toEqual({
      [drafts[0]!]: 'NOT_REVIEWABLE',
      [drafts[1]!]: 'BLOCKING_ISSUES',
      [blocked]: 'NOT_REVIEWABLE',
      [missing]: 'NOT_FOUND',
    });
  });

  it('regenerate writes a new version and replaces the old one', async () => {
    const old = drafts[1]!;
    const res = await member.client.post(
      path(`/drafts/${old}/regenerate`),
      { instructions: 'Mention their new patient app' },
      idem(),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body).toMatchObject({ status: 'PENDING_GENERATION', version: 2 });
    expect((await h.prisma.messageDraft.findUniqueOrThrow({ where: { id: old } })).status).toBe(
      'SUPERSEDED',
    );
  });

  it('reject stops that lead (owner decision 2026-12-07)', async () => {
    const [fresh] = await simulateGeneration(campaignId);
    const res = await member.client.post(path(`/drafts/${fresh}/reject`), {});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('REJECTED');
    const draft = await h.prisma.messageDraft.findUniqueOrThrow({
      where: { id: fresh! },
      select: { recipient: { select: { status: true, stopReason: true } } },
    });
    expect(draft.recipient).toEqual({ status: 'STOPPED', stopReason: 'draft_rejected' });
    expect((await reader.client.post(path(`/drafts/${drafts[2]}/reject`), {})).status).toBe(403);
  });
});

describe('launch checks and approval (APR-03, APR-04, ADR-0017)', () => {
  beforeAll(async () => {
    await setFooter(true);
  });

  it('lists every check with a fix target; launch is refused while one fails (422)', async () => {
    const id = await campaignWith(owner, box.owner!, ['l9'], 'Checks');
    const res = await owner.client.get(path(`/campaigns/${id}/launch-checks`));
    const checks = LaunchChecksSchema.parse(res.body);
    expect(checks.ready).toBe(false);
    expect(checks.checks.find((x) => x.id === 'STEP1_DRAFTS')).toMatchObject({
      status: 'FAIL',
      fix: 'campaign-review',
    });
    expect(checks.checks.find((x) => x.id === 'DNS_AUTH')?.status).toBe('PASS');
    const launch = await owner.client.post(
      path(`/campaigns/${id}/launch`),
      {},
      { ...ifMatch(await etagOf(owner, id)), ...idem() },
    );
    expect(launch.status).toBe(422);
    expect(launch.body.code).toBe('LAUNCH_CHECKS_FAILED');
    expect(checkIds(launch.body)).toContain('STEP1_DRAFTS');
  });

  it('a Member cannot launch while approval is ON; can when it is OFF (critical)', async () => {
    const id = await readyCampaign(member, box.member!, 'l10', 'Member direct');
    const denied = await member.client.post(
      path(`/campaigns/${id}/launch`),
      {},
      { ...ifMatch(await etagOf(member, id)), ...idem() },
    );
    expect(denied.status).toBe(403);
    expect((await h.prisma.campaign.findUniqueOrThrow({ where: { id } })).status).toBe('DRAFT');

    await setApprovalRequired(false);
    try {
      const ok = await member.client.post(
        path(`/campaigns/${id}/launch`),
        {},
        { ...ifMatch(await etagOf(member, id)), ...idem() },
      );
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(LaunchResultSchema.parse(ok.body).campaign).toMatchObject({ status: 'ACTIVE' });
      expect(ok.body.campaign.launchedAt).not.toBeNull();
    } finally {
      await setApprovalRequired(true);
    }
  });

  it('Member submits → Admin approves → Active; the requester is notified (APR-04)', async () => {
    const id = await readyCampaign(member, box.member!, 'l11', 'Approval flow');
    const submitted = await member.client.post(
      path(`/campaigns/${id}/submit-for-approval`),
      {},
      { ...ifMatch(await etagOf(member, id)), ...idem() },
    );
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    const result = LaunchResultSchema.parse(submitted.body);
    expect(result.campaign).toMatchObject({ status: 'PENDING_APPROVAL' });
    expect(result.campaign.approval).toMatchObject({
      status: 'PENDING',
      requestedBy: { id: member.id },
    });
    expect(result.approvers).toHaveLength(2);
    const requested = await notifyJobs('campaign.launch_requested', id);
    expect(requested.map((j) => (j.data as { entity: { id: string } }).entity.id).sort()).toEqual(
      [owner.id, admin.id].sort(),
    );

    const pending = await admin.client.get(path('/campaign-approvals'));
    const approval = ApprovalPageSchema.parse(pending.body).data.find((a) => a.campaign.id === id);
    expect(approval).toMatchObject({
      status: 'PENDING',
      campaign: { enrolled: 1, senders: 1 },
      requestedBy: { id: member.id },
    });
    expect(approval!.checks.length).toBeGreaterThan(5);

    // Members can't approve; nobody approves their own request.
    expect(
      (await member.client.post(path(`/campaign-approvals/${approval!.id}/approve`), {}, idem()))
        .status,
    ).toBe(403);
    const ok = await admin.client.post(
      path(`/campaign-approvals/${approval!.id}/approve`),
      {},
      idem(),
    );
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.campaign).toMatchObject({ status: 'ACTIVE', approval: { status: 'APPROVED' } });
    expect(await notifyJobs('campaign.launch_decided', id)).toHaveLength(1);
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId: ws, action: 'campaign.launch_approved', targetId: id },
    });
    expect(audit?.actorUserId).toBe(admin.id);
  });

  it('refuses self-approval; rejecting needs a comment and returns the campaign to Draft', async () => {
    const id = await readyCampaign(admin, box.admin!, 'l12', 'Admin request');
    const submitted = await admin.client.post(
      path(`/campaigns/${id}/submit-for-approval`),
      {},
      { ...ifMatch(await etagOf(admin, id)), ...idem() },
    );
    expect(submitted.status).toBe(200);
    const approvalId = submitted.body.campaign.approval.id as string;
    const self = await admin.client.post(
      path(`/campaign-approvals/${approvalId}/approve`),
      {},
      idem(),
    );
    expect(self.status).toBe(403);
    expect(self.body.reason).toBe('SELF_APPROVAL');

    const empty = await owner.client.post(path(`/campaign-approvals/${approvalId}/reject`), {
      comment: '  ',
    });
    expect(empty.status).toBe(400);
    const rejected = await owner.client.post(path(`/campaign-approvals/${approvalId}/reject`), {
      comment: 'Tighten the first email',
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(200);
    expect(rejected.body.campaign).toMatchObject({
      status: 'DRAFT',
      approval: {
        status: 'REJECTED',
        comment: 'Tighten the first email',
        decidedBy: { id: owner.id },
      },
    });
    const again = await owner.client.post(
      path(`/campaign-approvals/${approvalId}/approve`),
      {},
      idem(),
    );
    expect(again.status).toBe(409);
    expect(again.body.reason).toBe('APPROVAL_NOT_PENDING');
  });

  it('a change after submission makes the request stale (409 APPROVAL_STALE)', async () => {
    const id = await readyCampaign(member, box.member!, 'l13', 'Stale');
    const submitted = await member.client.post(
      path(`/campaigns/${id}/submit-for-approval`),
      {},
      { ...ifMatch(await etagOf(member, id)), ...idem() },
    );
    const approvalId = submitted.body.campaign.approval.id as string;
    // A change that bypassed the API hooks: the hash still catches it.
    await h.prisma.campaignMailbox.updateMany({ where: { campaignId: id }, data: { weight: 5 } });
    const res = await owner.client.post(
      path(`/campaign-approvals/${approvalId}/approve`),
      {},
      idem(),
    );
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe('APPROVAL_STALE');
    const campaign = await h.prisma.campaign.findUniqueOrThrow({ where: { id } });
    expect(campaign.status).toBe('DRAFT');
    expect(
      (await h.prisma.campaignApproval.findUniqueOrThrow({ where: { id: approvalId } })).status,
    ).toBe('CANCELED');
  });

  it('a sequence change cancels a pending request (APR-04 AC3)', async () => {
    const id = await readyCampaign(owner, box.owner!, 'l14', 'Edit after submit');
    const submitted = await owner.client.post(
      path(`/campaigns/${id}/submit-for-approval`),
      {},
      { ...ifMatch(await etagOf(owner, id)), ...idem() },
    );
    expect(submitted.status).toBe(200);
    const setup = CampaignSetupSchema.parse(submitted.body.campaign);
    const steps = setup.steps.map(({ stepOrder: _o, ...s }) => ({
      ...s,
      aiInstructions: s.aiInstructions ?? undefined,
    }));
    steps[0] = { ...steps[0]!, aiInstructions: 'Keep it short' };
    const put = await owner.client.put(
      path(`/campaigns/${id}/steps`),
      { steps },
      ifMatch(await etagOf(owner, id)),
    );
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body).toMatchObject({ status: 'DRAFT', approval: { status: 'CANCELED' } });
  });

  it('the plan limit on active campaigns blocks a launch (ACTIVE_CAMPAIGN_LIMIT)', async () => {
    await h.prisma.workspace.update({ where: { id: ws }, data: { planKey: 'trial' } });
    try {
      const id = await readyCampaign(owner, box.owner!, 'l15', 'Over the limit');
      const res = await owner.client.post(
        path(`/campaigns/${id}/launch`),
        {},
        { ...ifMatch(await etagOf(owner, id)), ...idem() },
      );
      expect(res.status).toBe(422);
      expect(checkIds(res.body)).toContain('ACTIVE_CAMPAIGN_LIMIT');
    } finally {
      await h.prisma.workspace.update({ where: { id: ws }, data: { planKey: 'starter' } });
    }
  });
});

describe('active-campaign slots (PRD §8.3, ADR-0070)', () => {
  const launch = async (id: string) =>
    owner.client.post(
      path(`/campaigns/${id}/launch`),
      {},
      { ...ifMatch(await etagOf(owner, id)), ...idem() },
    );
  const used = () =>
    h.prisma.campaign.count({ where: { workspaceId: ws, ...CAMPAIGN_SLOT_WHERE } });
  const setLimit = async (value: number) => {
    await h.prisma.entitlement.deleteMany({ where: { workspaceId: ws, key: 'activeCampaigns' } });
    await h.prisma.entitlement.create({
      data: { workspaceId: ws, key: 'activeCampaigns', value: BigInt(value), source: 'OVERRIDE' },
    });
  };
  afterAll(async () => {
    await h.prisma.entitlement.deleteMany({ where: { workspaceId: ws, key: 'activeCampaigns' } });
  });

  it('uses the custom limit, gives the last slot to one of two launches, and names the limit', async () => {
    const [a, b] = [
      await readyCampaign(owner, box.owner!, 'l17', 'Slot one'),
      await readyCampaign(owner, box.owner!, 'l18', 'Slot two'),
    ];
    const before = await used();
    await setLimit(before + 1);
    const results = await Promise.all([launch(a), launch(b)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
    expect(await used()).toBe(before + 1);
    const refused = results.find((r) => r.status === 422)!;
    const check = (refused.body.checks as Array<{ id: string; limit?: unknown }>).find(
      (x) => x.id === 'ACTIVE_CAMPAIGN_LIMIT',
    );
    expect(check?.limit).toEqual({
      key: 'activeCampaigns',
      used: before + 1,
      limit: before + 1,
    });

    // Paused by the system until the emails reset: the slot stays taken. Paused by a person: free.
    const [won, lost] = results[0].status === 200 ? [a, b] : [b, a];
    const pause = (pausedReason: 'EMAIL_LIMIT_REACHED' | 'MANUAL') =>
      h.prisma.campaign.update({ where: { id: won }, data: { status: 'PAUSED', pausedReason } });
    await pause('EMAIL_LIMIT_REACHED');
    expect(checkIds((await launch(lost)).body)).toContain('ACTIVE_CAMPAIGN_LIMIT');
    await pause('MANUAL');
    const now = await launch(lost);
    expect(now.status, JSON.stringify(now.body)).toBe(200);
  });
});

describe('roles and tenancy', () => {
  it('read-only members can read but not act; non-members get 404 on every route', async () => {
    const id = await campaignWith(owner, box.owner!, ['l16'], 'Tenancy');
    const [draft] = await generateAndStore(owner, id);
    expect((await reader.client.get(path(`/campaigns/${id}/drafts`))).status).toBe(200);
    expect((await reader.client.get(path(`/campaigns/${id}/launch-checks`))).status).toBe(200);
    expect(
      (await reader.client.post(path(`/drafts/${draft}/approve`), {}, ifMatch('W/"1"'))).status,
    ).toBe(403);
    expect(
      (await reader.client.post(path(`/campaigns/${id}/submit-for-approval`), {}, idem())).status,
    ).toBe(403);

    const approval = await h.prisma.campaignApproval.findFirstOrThrow({
      where: { workspaceId: ws },
    });
    const responses = await Promise.all([
      outsider.client.get(path(`/campaigns/${id}/drafts/summary`)),
      outsider.client.post(path(`/campaigns/${id}/drafts/generate`), {}, idem()),
      outsider.client.get(path(`/campaigns/${id}/drafts`)),
      outsider.client.get(path(`/drafts/${draft}`)),
      outsider.client.patch(
        path(`/drafts/${draft}`),
        { subject: 'x', bodyText: 'y' },
        ifMatch('W/"1"'),
      ),
      outsider.client.post(path(`/drafts/${draft}/approve`), {}, ifMatch('W/"1"')),
      outsider.client.post(path('/drafts/bulk-approve'), { ids: [draft] }),
      outsider.client.post(path(`/drafts/${draft}/regenerate`), {}, idem()),
      outsider.client.post(path(`/drafts/${draft}/reject`), {}),
      outsider.client.get(path(`/campaigns/${id}/launch-checks`)),
      outsider.client.post(path(`/campaigns/${id}/launch`), {}, { ...ifMatch('W/"1"'), ...idem() }),
      outsider.client.post(
        path(`/campaigns/${id}/submit-for-approval`),
        {},
        { ...ifMatch('W/"1"'), ...idem() },
      ),
      outsider.client.get(path('/campaign-approvals')),
      outsider.client.post(path(`/campaign-approvals/${approval.id}/approve`), {}, idem()),
      outsider.client.post(path(`/campaign-approvals/${approval.id}/reject`), { comment: 'x' }),
    ]);
    expect(responses.map((r) => r.status)).toEqual(responses.map(() => 404));
    // The draft is untouched.
    expect((await h.prisma.messageDraft.findUniqueOrThrow({ where: { id: draft! } })).status).toBe(
      'NEEDS_REVIEW',
    );
  });
});
