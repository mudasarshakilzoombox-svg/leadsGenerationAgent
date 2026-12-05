/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD SCO-02 to SCO-05 (P2.8, ADR-0052): tier overrides and disqualification (visible,
// reversible, audited without the reason text), "Rescore with new version" (leads move to the
// active version, one per contact, with progress from the database), score cards on the contact
// detail, the Find Leads score sort, per-ICP weights, list building from scored leads, roles and
// cross-tenant 404s on every route.
import { DEFAULT_SCORING_WEIGHTS, IcpScoringSchema, LeadScoreCardSchema } from '@lga/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let ws: string;
let otherWs: string;
let profileId: string;
let v1: string;
let v2: string;
const contact: Record<string, string> = {};
const lead: Record<string, string> = {};

const path = (p = '', workspace = ws) => `/workspaces/${workspace}${p}`;
const audits = (action: string) =>
  h.prisma.auditLog.findMany({ where: { workspaceId: ws, action }, orderBy: { createdAt: 'asc' } });
const row = (id: string) => h.prisma.lead.findUniqueOrThrow({ where: { id } });

/** A computed score as the runner stores it (breakdown with reasons). */
async function scored(leadId: string, score: number, tier: 'A' | 'B' | 'C' | 'D') {
  await h.prisma.leadScore.create({
    data: {
      workspaceId: ws,
      leadId,
      score,
      tier,
      scoringVersion: 'v1',
      icpVersion: 1,
      breakdown: {
        fit: score,
        persona: score,
        dataQuality: score,
        intent: null,
        engagement: null,
        aiAdjustment: null,
        weights: DEFAULT_SCORING_WEIGHTS,
        reasons: [
          {
            component: 'fit',
            code: 'industry',
            outcome: 'MATCH',
            text: 'Industry matches: Software',
          },
          { component: 'dataQuality', code: 'email', outcome: 'MISS', text: 'Email is invalid' },
        ],
        inputHash: `hash-${leadId}`,
        schemaVersion: 1,
      },
    },
  });
  await h.prisma.lead.update({
    where: { id: leadId },
    data: { score, tier, scoredAt: new Date(), scoreRequestedAt: null },
  });
}

beforeAll(async () => {
  h = await Harness.create();
  owner = await h.verifiedUser('sco-owner');
  ws = await h.createWorkspace(owner.client, 'Scoring Co');
  await h.allowSeats(ws, 10);
  admin = await h.addMember(owner.client, ws, 'ADMIN', 'sco-admin');
  member = await h.addMember(owner.client, ws, 'MEMBER', 'sco-member');
  reader = await h.addMember(owner.client, ws, 'READ_ONLY', 'sco-reader');
  outsider = await h.verifiedUser('sco-outsider');
  otherWs = await h.createWorkspace(outsider.client, 'Other Co');

  const p = h.prisma;
  profileId = (
    await p.businessProfile.create({
      data: {
        workspaceId: ws,
        name: 'Scoring Profile',
        websiteUrl: 'https://scoring.test',
        domain: `scoring-${ws.slice(-6)}.test`,
        status: 'READY',
      },
    })
  ).id;
  const first = await p.icp.create({
    data: { workspaceId: ws, businessProfileId: profileId, name: 'Ops buyers', status: 'ACTIVE' },
  });
  v1 = first.id;
  await p.targetSegment.create({
    data: { workspaceId: ws, icpId: v1, name: 'Operations leader', titleKeywords: ['ops'] },
  });
  const company = await p.company.create({
    data: {
      workspaceId: ws,
      name: 'Brightdesk',
      domain: 'brightdesk.example',
      industry: 'Software',
    },
  });
  for (const key of ['ada', 'bob', 'cy']) {
    contact[key] = (
      await p.contact.create({
        data: {
          workspaceId: ws,
          companyId: company.id,
          fullName: key,
          title: 'Head of Ops',
          lawfulBasis: 'LEGITIMATE_INTEREST',
          source: 'MANUAL',
        },
      })
    ).id;
    lead[key] = (
      await p.lead.create({
        data: { workspaceId: ws, contactId: contact[key], icpId: v1, stage: 'QUALIFIED' },
      })
    ).id;
  }
  await scored(lead.ada!, 85, 'A');
  await scored(lead.bob!, 45, 'C');
});

afterAll(async () => {
  await h?.close();
});

describe('tier override (SCO-03)', () => {
  it('a Member overrides the tier with a reason; the card shows who and why', async () => {
    const res = await member.client.put(path(`/leads/${lead.ada}/tier-override`), {
      tier: 'D',
      reason: 'Existing customer of a partner',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const card = LeadScoreCardSchema.parse(res.body);
    expect(card).toMatchObject({
      tier: 'D',
      computedTier: 'A',
      score: 85,
      override: { tier: 'D', reason: 'Existing customer of a partner', byName: expect.any(String) },
    });
    expect(card.breakdown?.reasons[0]?.text).toBe('Industry matches: Software');
    expect(await row(lead.ada!)).toMatchObject({ tier: 'D', tierOverride: 'D' });

    const [audit] = await audits('lead.tier_overridden');
    expect(audit!.metadata).toEqual({ from: 'A', to: 'D', icpId: v1 });
    expect(JSON.stringify(audit)).not.toContain('partner');
    const timeline = await h.prisma.leadActivity.findMany({
      where: { leadId: lead.ada, type: 'TIER_OVERRIDDEN' },
    });
    expect(timeline).toEqual([
      expect.objectContaining({ actorType: 'USER', actorUserId: member.id }),
    ]);
  });

  it('shows overrides in Find Leads and on the contact detail', async () => {
    const leads = await owner.client.get(path(`/leads?icpId=${v1}`));
    const ada = leads.body.data.find((l: { id: string }) => l.id === lead.ada);
    expect(ada).toMatchObject({ tier: 'D', tierOverridden: true, scoringPending: false });
    expect(ada.topReasons.map((r: { text: string }) => r.text)).toEqual([
      'Industry matches: Software',
      'Email is invalid',
    ]);
    const detail = await reader.client.get(path(`/contacts/${contact.ada}`));
    expect(detail.status).toBe(200);
    expect(detail.body.leads).toEqual([
      expect.objectContaining({
        id: lead.ada,
        icp: { id: v1, name: 'Ops buyers', version: 1 },
        override: expect.objectContaining({ tier: 'D' }),
        history: [expect.objectContaining({ score: 85, tier: 'A' })],
      }),
    ]);
  });

  it('clearing the override restores the computed tier', async () => {
    const res = await admin.client.delete(path(`/leads/${lead.ada}/tier-override`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ tier: 'A', override: null });
    expect(await row(lead.ada!)).toMatchObject({
      tier: 'A',
      tierOverride: null,
      overrideReason: null,
    });
    expect((await audits('lead.override_cleared'))[0]!.metadata).toEqual({
      from: 'D',
      to: 'A',
      icpId: v1,
    });
  });

  it('validates the tier and the reason', async () => {
    for (const body of [{ tier: 'E', reason: 'x' }, { tier: 'A' }, { tier: 'A', reason: '  ' }]) {
      const res = await owner.client.put(path(`/leads/${lead.ada}/tier-override`), body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });
});

describe('disqualify (SCO-03)', () => {
  it('disqualifies with a reason and requalifies to the earlier stage', async () => {
    const res = await owner.client.post(path(`/leads/${lead.bob}/disqualify`), {
      reason: 'Not a decision maker',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      stage: 'DISQUALIFIED',
      disqualified: { reason: 'Not a decision maker' },
    });
    expect(
      (await owner.client.post(path(`/leads/${lead.bob}/disqualify`), { reason: 'x' })).status,
    ).toBe(409);
    const [audit] = await audits('lead.disqualified');
    expect(audit!.metadata).toEqual({ from: 'QUALIFIED', icpId: v1 });
    expect(JSON.stringify(audit)).not.toContain('decision maker');

    const back = await member.client.post(path(`/leads/${lead.bob}/requalify`));
    expect(back.status).toBe(200);
    expect(back.body).toMatchObject({ stage: 'QUALIFIED', disqualified: null });
    expect(await row(lead.bob!)).toMatchObject({ stage: 'QUALIFIED', disqualifiedReason: null });
    expect((await member.client.post(path(`/leads/${lead.bob}/requalify`))).status).toBe(409);
  });
});

describe('Find Leads sort and lists from scored leads (SCO-01, SCO-05)', () => {
  it('sorts by score, unscored last, across pages', async () => {
    const first = await owner.client.get(path(`/leads?sort=score&limit=2&icpId=${v1}`));
    expect(first.status).toBe(200);
    expect(first.body.data.map((l: { id: string }) => l.id)).toEqual([lead.ada, lead.bob]);
    const next = await owner.client.get(
      path(
        `/leads?sort=score&limit=2&icpId=${v1}&cursor=${encodeURIComponent(first.body.nextCursor)}`,
      ),
    );
    expect(next.body.data.map((l: { id: string }) => l.id)).toEqual([lead.cy]);
    expect(next.body.data[0]).toMatchObject({ score: null, scoringPending: true });
    // A cursor of the other sort is refused.
    const mixed = await owner.client.get(
      path(`/leads?sort=newest&cursor=${encodeURIComponent(first.body.nextCursor)}`),
    );
    expect(mixed.status).toBe(400);
  });

  it('builds a list from selected leads (bulk add)', async () => {
    const list = await member.client.post(path('/lead-lists'), { name: 'Top tier' });
    expect(list.status).toBe(201);
    const added = await member.client.post(path(`/lead-lists/${list.body.id}/members`), {
      leadIds: [lead.ada, lead.bob],
    });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect(added.body).toMatchObject({ added: 2, alreadyInList: 0 });
    expect(
      (
        await reader.client.post(path(`/lead-lists/${list.body.id}/members`), {
          leadIds: [lead.cy],
        })
      ).status,
    ).toBe(403);
    const detail = await reader.client.get(path(`/lead-lists/${list.body.id}`));
    expect(detail.body.leads.map((l: { tier: string }) => l.tier).sort()).toEqual(['A', 'C']);
  });
});

describe('weights and rescoring (SCO-01 AC2, SCO-04, ICP-03 AC2)', () => {
  it('reads the default weights and the progress of an ICP', async () => {
    const res = await reader.client.get(path(`/icps/${v1}/scoring`));
    expect(res.status).toBe(200);
    expect(IcpScoringSchema.parse(res.body)).toMatchObject({
      weights: DEFAULT_SCORING_WEIGHTS,
      defaultWeights: DEFAULT_SCORING_WEIGHTS,
      leads: { total: 3, pending: 1, onOlderVersions: 0 },
    });
  });

  it('refuses weights that do not add up to 100', async () => {
    const etag = (await owner.client.get(path(`/icps/${v1}`))).headers.etag as string;
    const res = await owner.client.patch(
      path(`/icps/${v1}`),
      { scoringWeights: { fit: 60, persona: 30, dataQuality: 20 } },
      { 'If-Match': etag },
    );
    expect(res.status).toBe(400);
  });

  it('a weights change creates a new version that rescores every lead of the ICP', async () => {
    const etag = (await owner.client.get(path(`/icps/${v1}`))).headers.etag as string;
    const edit = await member.client.patch(
      path(`/icps/${v1}`),
      { scoringWeights: { fit: 40, persona: 40, dataQuality: 20 } },
      { 'If-Match': etag },
    );
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect(edit.body).toMatchObject({
      version: 2,
      status: 'DRAFT',
      scoringWeights: { fit: 40, persona: 40, dataQuality: 20 },
    });
    v2 = edit.body.id;

    // A rescore only runs on the active version.
    const early = await owner.client.post(path('/leads/rescore'), { icpId: v2 });
    expect(early.status).toBe(409);
    expect(early.body.reason).toBe('ICP_NOT_ACTIVE');

    const activateTag = (await owner.client.get(path(`/icps/${v2}`))).headers.etag as string;
    const activated = await owner.client.post(
      path(`/icps/${v2}/activate`),
      {},
      {
        'If-Match': activateTag,
      },
    );
    expect(activated.status, JSON.stringify(activated.body)).toBe(200);
    // Bob already has a lead on the new version (found again by discovery): it stays put.
    const bobV2 = await h.prisma.lead.create({
      data: { workspaceId: ws, contactId: contact.bob!, icpId: v2 },
    });

    const before = await owner.client.get(path(`/icps/${v2}/scoring`));
    expect(before.body.leads).toMatchObject({ total: 1, onOlderVersions: 3 });

    const res = await member.client.post(path('/leads/rescore'), { icpId: v2 });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(IcpScoringSchema.parse(res.body)).toMatchObject({
      version: 2,
      weights: { fit: 40, persona: 40, dataQuality: 20 },
      leads: { total: 3, pending: 3, onOlderVersions: 1 },
    });
    expect((await row(lead.ada!)).icpId).toBe(v2);
    expect((await row(lead.cy!)).icpId).toBe(v2);
    expect(await row(lead.bob!)).toMatchObject({ icpId: v1 });
    expect((await row(lead.bob!)).scoreRequestedAt).not.toBeNull();
    expect((await row(bobV2.id)).scoreRequestedAt).not.toBeNull();
    // List memberships follow the lead.
    const lists = await owner.client.get(path('/lead-lists'));
    expect(lists.body.data[0].membersCount).toBe(2);

    const [audit] = await audits('leads.rescore_requested');
    expect(audit!.metadata).toEqual({ version: 2, moved: 2, marked: 4 });
  });

  it('rejects an unknown or archived ICP', async () => {
    expect((await owner.client.post(path('/leads/rescore'), { icpId: v1 })).status).toBe(409);
    const missing = '0195f000-0000-7000-8000-0000000000ff';
    expect((await owner.client.post(path('/leads/rescore'), { icpId: missing })).status).toBe(404);
    expect((await owner.client.get(path(`/icps/${missing}/scoring`))).status).toBe(404);
  });
});

describe('roles and tenancy', () => {
  it('Read-only users cannot change scores', async () => {
    const calls = [
      () => reader.client.put(path(`/leads/${lead.ada}/tier-override`), { tier: 'B', reason: 'x' }),
      () => reader.client.delete(path(`/leads/${lead.ada}/tier-override`)),
      () => reader.client.post(path(`/leads/${lead.ada}/disqualify`), { reason: 'x' }),
      () => reader.client.post(path(`/leads/${lead.ada}/requalify`)),
      () => reader.client.post(path('/leads/rescore'), { icpId: v2 }),
    ];
    for (const call of calls) expect((await call()).status).toBe(403);
  });

  it('another workspace gets 404 for every route and cannot reach these leads', async () => {
    const theirs = (p: string) => path(p, otherWs);
    const calls = [
      () =>
        outsider.client.put(theirs(`/leads/${lead.ada}/tier-override`), { tier: 'B', reason: 'x' }),
      () => outsider.client.delete(theirs(`/leads/${lead.ada}/tier-override`)),
      () => outsider.client.post(theirs(`/leads/${lead.ada}/disqualify`), { reason: 'x' }),
      () => outsider.client.post(theirs(`/leads/${lead.ada}/requalify`)),
      () => outsider.client.post(theirs('/leads/rescore'), { icpId: v2 }),
      () => outsider.client.get(theirs(`/icps/${v2}/scoring`)),
      // Their own session on our workspace is not a member: 404 as well.
      () => outsider.client.get(path(`/icps/${v2}/scoring`)),
      () =>
        outsider.client.put(path(`/leads/${lead.ada}/tier-override`), { tier: 'B', reason: 'x' }),
    ];
    for (const call of calls) {
      const res = await call();
      expect(res.status, JSON.stringify(res.body)).toBe(404);
    }
    expect(await row(lead.ada!)).toMatchObject({ tierOverride: null });
  });
});
