/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD CAM-13 Quick start, CAM-14 lead refill and APR-01 AC5 "Approve all that pass" (P3.7,
// ADR-0064), against the fake Hunter: the campaign, its senders and lead run in one go, the
// confirmation above 500 contacts, the quality bar (warnings, blocks and injection suspicion stay
// for a person), the expected-count 409, refill settings with If-Match, roles and cross-tenant 404s.
import { randomBytes } from 'node:crypto';
import {
  ApprovePassingResultSchema,
  CampaignLeadRunStateSchema,
  CampaignSetupSchema,
  DraftSummarySchema,
  QUEUE_NAMES,
  QuickStartResultSchema,
} from '@lga/contracts';
import { QueueRegistry, SharedCircuitBreaker } from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let ws: string;
let profileId: string;
let icpId: string;
let otherIcpId: string;
let ownerBox: string;
const c: Record<string, string> = {};

const path = (p = '') => `/workspaces/${ws}${p}`;
const idem = () => ({ 'Idempotency-Key': `qs-${randomBytes(8).toString('hex')}` });
const ifMatch = (etag: string) => ({ 'If-Match': etag });

async function planned(user: TestUser = owner, icp = icpId): Promise<string> {
  const res = await user.client.post(path('/discovery-runs'), { icpId: icp }, idem());
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.id as string;
}

async function activeIcp(name: string): Promise<string> {
  const row = await h.prisma.icp.create({
    data: {
      workspaceId: ws,
      businessProfileId: profileId,
      name,
      status: 'ACTIVE',
      activatedAt: new Date(),
      firmographics: {
        industries: ['Software'],
        employeeRanges: ['51-200'],
        revenueRanges: [],
        countries: ['US'],
        technologies: [],
        keywords: ['help desk'],
      },
      exclusions: { industries: [], countries: [], domains: [] },
    },
  });
  await h.prisma.targetSegment.create({
    data: {
      workspaceId: ws,
      icpId: row.id,
      name: 'Support leaders',
      titleKeywords: ['Head of Support'],
      seniorities: ['DIRECTOR'],
      departments: ['Customer success'],
    },
  });
  return row.id;
}

/** A Draft campaign with the owner's mailbox and the given leads, drafts stored for review. */
async function campaignWithDrafts(user: TestUser, keys: string[], name: string) {
  const created = await user.client.post(
    path('/campaigns'),
    { name, businessProfileId: profileId, icpId },
    idem(),
  );
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = CampaignSetupSchema.parse(created.body).id;
  const enrolled = await user.client.post(
    path(`/campaigns/${id}/enrollments`),
    { source: { kind: 'contacts', contactIds: keys.map((k) => c[k]!) } },
    idem(),
  );
  expect(enrolled.status, JSON.stringify(enrolled.body)).toBe(200);
  const gen = await user.client.post(path(`/campaigns/${id}/drafts/generate`), {}, idem());
  expect(gen.status, JSON.stringify(gen.body)).toBe(202);
  return id;
}

/** What the worker stores (tested in apps/worker), with the given lint result per lead. */
async function store(
  campaignId: string,
  kind: Record<string, 'clean' | 'warning' | 'blocked' | 'suspected'>,
) {
  const drafts = await h.prisma.messageDraft.findMany({
    where: { workspaceId: ws, status: 'PENDING_GENERATION', recipient: { campaignId } },
    select: { id: true, recipient: { select: { contactId: true } } },
  });
  for (const d of drafts) {
    const key = Object.keys(c).find((k) => c[k] === d.recipient.contactId)!;
    const k = kind[key] ?? 'clean';
    await h.prisma.messageDraft.update({
      where: { id: d.id },
      data: {
        status: 'NEEDS_REVIEW',
        subject: 'Faster replies for your team',
        bodyText: 'Hi there,\n\nWe help support teams answer tickets faster.\n\nSam',
        hasBlockingIssues: k === 'blocked',
        injectionSuspected: k === 'suspected',
        lintWarnings:
          k === 'warning'
            ? [{ code: 'SPAM_PHRASE', severity: 'WARN', message: 'Spammy phrase.' }]
            : k === 'blocked'
              ? [{ code: 'PLACEHOLDER', severity: 'BLOCK', message: 'Placeholder left.' }]
              : [],
      },
    });
  }
}

beforeAll(async () => {
  h = await Harness.create({ INTEGRATIONS_MODE: 'fake' });
  await h.app.get(SharedCircuitBreaker).reset('hunter');
  owner = await h.verifiedUser('qs-owner');
  ws = await h.createWorkspace(owner.client, 'Quick Start Co');
  await h.allowSeats(ws, 10);
  member = await h.addMember(owner.client, ws, 'MEMBER', 'qs-member');
  reader = await h.addMember(owner.client, ws, 'READ_ONLY', 'qs-reader');
  outsider = await h.verifiedUser('qs-outsider');
  await h.createWorkspace(outsider.client, 'Outsider Co');
  await h.prisma.workspace.update({
    where: { id: ws },
    data: {
      planKey: 'starter',
      physicalAddress: { line1: '1 Market St', city: 'London', country: 'GB' },
      privacyNoticeUrl: 'https://qs.example/privacy',
    },
  });
  const p = h.prisma;
  profileId = (
    await p.businessProfile.create({
      data: {
        workspaceId: ws,
        name: 'QS Profile',
        websiteUrl: 'https://qs.example',
        domain: `qs-${ws.slice(-6)}.example`,
        status: 'READY',
      },
    })
  ).id;
  icpId = await activeIcp('Support teams');
  otherIcpId = await activeIcp('Other team');
  const company = (
    await p.company.create({ data: { workspaceId: ws, name: 'Acme', domain: 'acme-qs.example' } })
  ).id;
  for (let i = 1; i <= 8; i++) {
    const key = `l${i}`;
    const email = `${key}@acme-qs.example`;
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
  ownerBox = (
    await p.inboxConnection.create({
      data: {
        workspaceId: ws,
        ownerUserId: owner.id,
        provider: 'SMTP_IMAP',
        status: 'CONNECTED',
        emailAddress: `owner-${ws.slice(-6)}@gmail.com`,
        emailNormalized: `owner-${ws.slice(-6)}@gmail.com`,
        dailyLimit: 30,
      },
    })
  ).id;
  // Another person's mailbox is never added to the owner's Quick start campaign.
  await p.inboxConnection.create({
    data: {
      workspaceId: ws,
      ownerUserId: member.id,
      provider: 'SMTP_IMAP',
      status: 'CONNECTED',
      emailAddress: `member-${ws.slice(-6)}@gmail.com`,
      emailNormalized: `member-${ws.slice(-6)}@gmail.com`,
      dailyLimit: 30,
    },
  });
});

afterAll(async () => {
  await h?.app.get(QueueRegistry).get(QUEUE_NAMES.discovery).drain(true);
  await h?.close();
});

describe('Quick start (CAM-13)', () => {
  it('creates a Draft with the caller’s own senders and a lead run, and starts the search', async () => {
    const runId = await planned();
    const res = await owner.client.post(
      path('/campaigns/quick-start'),
      {
        name: 'Quick one',
        businessProfileId: profileId,
        icpId,
        discoveryRunId: runId,
        tiers: ['A', 'B'],
      },
      idem(),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const result = QuickStartResultSchema.parse(res.body);
    expect(result.run).toMatchObject({ kind: 'QUICK_START', status: 'FINDING', tiers: ['A', 'B'] });
    expect(result.run.discovery.status).toBe('QUEUED');

    const campaign = await h.prisma.campaign.findUniqueOrThrow({
      where: { id: result.campaignId },
      select: { status: true, mailboxes: { select: { inboxConnectionId: true } } },
    });
    expect(campaign.status).toBe('DRAFT');
    expect(campaign.mailboxes.map((m) => m.inboxConnectionId)).toEqual([ownerBox]);
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId: ws, action: 'campaign.quick_started', targetId: result.campaignId },
    });
    expect(audit?.actorUserId).toBe(owner.id);

    const state = await owner.client.get(path(`/campaigns/${result.campaignId}/lead-run`));
    expect(state.status).toBe(200);
    expect(CampaignLeadRunStateSchema.parse(state.body).run?.id).toBe(result.run.id);

    // The search now belongs to this campaign: it cannot start a second one.
    const again = await owner.client.post(
      path('/campaigns/quick-start'),
      { name: 'Again', businessProfileId: profileId, icpId, discoveryRunId: runId, tiers: ['A'] },
      idem(),
    );
    expect(again.status).toBe(409);
  });

  it('asks for a confirmation above 500 contacts and creates nothing without it', async () => {
    const runId = await planned(owner, otherIcpId);
    const row = await h.prisma.discoveryRun.findUniqueOrThrow({ where: { id: runId } });
    await h.prisma.discoveryRun.update({
      where: { id: runId },
      data: {
        estimate: { ...(row.estimate as object), contacts: 800, requiresConfirmation: true },
      },
    });
    const before = await h.prisma.campaign.count({ where: { workspaceId: ws } });
    const body = {
      name: 'Big one',
      businessProfileId: profileId,
      icpId: otherIcpId,
      discoveryRunId: runId,
      tiers: ['A'],
    };
    const res = await owner.client.post(path('/campaigns/quick-start'), body, idem());
    expect(res.status).toBe(428);
    expect(res.body.reason).toBe('CONFIRMATION_REQUIRED');
    expect(await h.prisma.campaign.count({ where: { workspaceId: ws } })).toBe(before);
    // Cleanup so later tests can plan this ICP again.
    await h.prisma.discoveryRun.update({ where: { id: runId }, data: { status: 'CANCELED' } });
  });

  it('refuses a search of another ICP (400) and an unknown one (404)', async () => {
    const runId = await planned(owner, otherIcpId);
    const res = await owner.client.post(
      path('/campaigns/quick-start'),
      { name: 'Mixed', businessProfileId: profileId, icpId, discoveryRunId: runId, tiers: ['A'] },
      idem(),
    );
    expect(res.status).toBe(400);
    const unknown = await owner.client.post(
      path('/campaigns/quick-start'),
      {
        name: 'Unknown',
        businessProfileId: profileId,
        icpId,
        discoveryRunId: '0195f000-0000-7000-8000-00000000dead',
        tiers: ['A'],
      },
      idem(),
    );
    expect(unknown.status).toBe(404);
    await h.prisma.discoveryRun.update({ where: { id: runId }, data: { status: 'CANCELED' } });
  });

  it('read-only members cannot quick start (403)', async () => {
    const res = await reader.client.post(
      path('/campaigns/quick-start'),
      {
        name: 'Nope',
        businessProfileId: profileId,
        icpId,
        discoveryRunId: '0195f000-0000-7000-8000-00000000beef',
        tiers: ['A'],
      },
      idem(),
    );
    expect(res.status).toBe(403);
  });
});

describe('Approve all that pass (APR-01 AC5)', () => {
  let campaignId: string;
  beforeAll(async () => {
    campaignId = await campaignWithDrafts(owner, ['l1', 'l2', 'l3', 'l4', 'l5'], 'Passing');
    await store(campaignId, { l3: 'warning', l4: 'blocked', l5: 'suspected' });
  });

  it('counts the drafts that pass in the summary', async () => {
    const res = await owner.client.get(path(`/campaigns/${campaignId}/drafts/summary`));
    expect(res.status).toBe(200);
    const s = DraftSummarySchema.parse(res.body);
    expect(s.passing).toBe(2);
    expect(s.suspected).toBe(1);
  });

  it('asks again when more pass than the user confirmed (409)', async () => {
    const res = await owner.client.post(path(`/campaigns/${campaignId}/drafts/approve-passing`), {
      expectedCount: 1,
    });
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe('PASSING_COUNT_CHANGED');
  });

  it('a Member cannot approve another person’s campaign (403)', async () => {
    const res = await member.client.post(path(`/campaigns/${campaignId}/drafts/approve-passing`), {
      expectedCount: 2,
    });
    expect(res.status).toBe(403);
  });

  it('approves only clean drafts; warnings, blocks and suspected inputs stay', async () => {
    const res = await owner.client.post(path(`/campaigns/${campaignId}/drafts/approve-passing`), {
      expectedCount: 2,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(ApprovePassingResultSchema.parse(res.body)).toEqual({
      approved: 2,
      remaining: 0,
      excluded: { warnings: 1, blocking: 1, suspected: 1 },
    });
    const left = await h.prisma.messageDraft.groupBy({
      by: ['status'],
      where: { workspaceId: ws, recipient: { campaignId } },
      _count: { _all: true },
    });
    const by = Object.fromEntries(left.map((g) => [g.status, g._count._all]));
    expect(by).toEqual({ APPROVED: 2, NEEDS_REVIEW: 3 });
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId: ws, action: 'draft.bulk_approved', targetId: campaignId },
      orderBy: { createdAt: 'desc' },
    });
    expect((audit?.metadata as { mode?: string } | null)?.mode).toBe('passing');
  });
});

describe('Lead refill settings (CAM-14)', () => {
  let campaignId: string;
  beforeAll(async () => {
    const created = await owner.client.post(
      path('/campaigns'),
      { name: 'Refill', businessProfileId: profileId, icpId },
      idem(),
    );
    expect(created.status).toBe(201);
    campaignId = created.body.id as string;
  });
  const body = { enabled: true, monthlyCreditCap: 60, tiers: ['A'] };

  it('needs If-Match and refuses a stale one', async () => {
    const missing = await owner.client.put(path(`/campaigns/${campaignId}/lead-refill`), body);
    expect(missing.status).toBe(428);
    const stale = await owner.client.put(
      path(`/campaigns/${campaignId}/lead-refill`),
      body,
      ifMatch('W/"999"'),
    );
    expect(stale.status).toBe(412);
  });

  it('turns refill on as the caller, audited, and shows it on the setup', async () => {
    const setup = await owner.client.get(path(`/campaigns/${campaignId}/setup`));
    const res = await owner.client.put(
      path(`/campaigns/${campaignId}/lead-refill`),
      body,
      ifMatch(setup.headers.etag as string),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const view = CampaignSetupSchema.parse(res.body).leadRefill!;
    expect(view).toMatchObject({
      enabled: true,
      monthlyCreditCap: 60,
      tiers: ['A'],
      stoppedReason: null,
      creditsUsedThisMonth: 0,
    });
    expect(view.enabledBy?.id).toBe(owner.id);
    // Our key: discovery 1 + verification 1 + draft 1.
    expect(view.creditsPerLead).toBe(3);
    expect(res.headers.etag).not.toBe(setup.headers.etag);
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId: ws, action: 'campaign.lead_refill_changed', targetId: campaignId },
    });
    expect(audit).not.toBeNull();
  });

  it('validates the cap (400) and refuses read-only members (403)', async () => {
    const setup = await owner.client.get(path(`/campaigns/${campaignId}/setup`));
    const low = await owner.client.put(
      path(`/campaigns/${campaignId}/lead-refill`),
      { ...body, monthlyCreditCap: 1 },
      ifMatch(setup.headers.etag as string),
    );
    expect(low.status).toBe(400);
    const ro = await reader.client.put(
      path(`/campaigns/${campaignId}/lead-refill`),
      body,
      ifMatch(setup.headers.etag as string),
    );
    expect(ro.status).toBe(403);
  });
});

describe('tenancy', () => {
  it('non-members get 404 on every new route', async () => {
    const campaign = await h.prisma.campaign.findFirstOrThrow({ where: { workspaceId: ws } });
    const id = campaign.id;
    const routes = [
      outsider.client.post(
        path('/campaigns/quick-start'),
        {
          name: 'X',
          businessProfileId: profileId,
          icpId,
          discoveryRunId: '0195f000-0000-7000-8000-00000000beef',
          tiers: ['A'],
        },
        idem(),
      ),
      outsider.client.get(path(`/campaigns/${id}/lead-run`)),
      outsider.client.put(
        path(`/campaigns/${id}/lead-refill`),
        { enabled: false, monthlyCreditCap: 50, tiers: ['A'] },
        ifMatch('W/"1"'),
      ),
      outsider.client.post(path(`/campaigns/${id}/drafts/approve-passing`), { expectedCount: 1 }),
    ];
    for (const res of await Promise.all(routes)) expect(res.status).toBe(404);
  });

  it('a campaign of another workspace is not found from this one', async () => {
    const theirs = await h.prisma.campaign.findFirst({ where: { workspaceId: { not: ws } } });
    if (!theirs) return;
    const res = await owner.client.get(path(`/campaigns/${theirs.id}/lead-run`));
    expect(res.status).toBe(404);
  });
});
