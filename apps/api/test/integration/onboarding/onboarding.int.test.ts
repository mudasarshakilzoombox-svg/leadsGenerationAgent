/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD WS-08 (P1.4, ADR-0043): the guided setup's derived step, deep links, the one-time
// "first ICP activated" milestone and the Owner's checklist dismissal. Role matrix, cross-tenant
// 404s and audit entries.
import { randomBytes } from 'node:crypto';
import { QUEUE_NAMES } from '@lga/contracts';
import { QueueRegistry } from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let workspaceId: string;
let outsiderWorkspaceId: string;

const ws = (path = '') => `/workspaces/${workspaceId}${path}`;
const key = () => `onb-${randomBytes(8).toString('hex')}`;
const site = () => `${randomBytes(4).toString('hex')}-co.example`;

const state = async (user: TestUser = owner, query = '') => {
  const res = await user.client.get(ws(`/onboarding${query}`));
  expect(res.status).toBe(200);
  return res.body;
};

beforeAll(async () => {
  h = await Harness.create();
  owner = await h.verifiedUser('onb-owner');
  const created = await owner.client.post('/workspaces', {
    name: 'Onboarding Co',
    websiteUrl: 'https://onboarding-co.example',
  });
  expect(created.status).toBe(201);
  workspaceId = created.body.id;
  await h.allowSeats(workspaceId, 10);
  await h.prisma.entitlement.create({
    data: {
      workspaceId,
      key: 'businessProfiles',
      value: 50n,
      source: 'OVERRIDE',
      reason: 'integration test',
    },
  });
  admin = await h.addMember(owner.client, workspaceId, 'ADMIN', 'onb-admin');
  member = await h.addMember(owner.client, workspaceId, 'MEMBER', 'onb-member');
  reader = await h.addMember(owner.client, workspaceId, 'READ_ONLY', 'onb-reader');
  outsider = await h.verifiedUser('onb-outsider');
  outsiderWorkspaceId = await h.createWorkspace(outsider.client, 'Outsider Co');
});
afterAll(async () => {
  await h?.app.get(QueueRegistry).get(QUEUE_NAMES.ai).drain(true);
  await h?.app.get(QueueRegistry).get(QUEUE_NAMES.website).drain(true);
  await h?.close();
});

describe('guided setup state (WS-08)', () => {
  it('asks an unverified user to confirm their email first', async () => {
    const { email, password } = await h.signup('onb-unverified');
    const client = h.client();
    await client.post('/auth/login', { email, password });
    const created = await client.post('/workspaces', { name: 'Unverified Co' });
    expect(created.status).toBe(201);
    h.trackWorkspace(created.body.id);
    const res = await client.get(`/workspaces/${created.body.id}/onboarding`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ step: 'verify_email', profileId: null });
  });

  it('walks a business from website to an active ICP, resuming from the records', async () => {
    // A new workspace starts at the website step, prefilled from signup.
    expect(await state()).toEqual({
      step: 'website',
      profileId: null,
      activeIcpId: null,
      suggestedName: 'Onboarding Co',
      suggestedWebsiteUrl: 'https://onboarding-co.example',
      milestones: [],
    });
    const overview = await owner.client.get(ws('/overview'));
    const hrefs = Object.fromEntries(
      overview.body.checklist.map((i: { key: string; href: string }) => [i.key, i.href]),
    );
    expect(hrefs).toMatchObject({ analyze_website: 'onboarding', activate_icp: 'onboarding' });
    expect(overview.body).toMatchObject({ checklistDismissed: false, milestones: [] });

    // Analysis queued.
    const created = await member.client.post(
      ws('/business-profiles'),
      { name: 'Onboarding Co', websiteUrl: site() },
      { 'Idempotency-Key': key() },
    );
    expect(created.status).toBe(202);
    const profileId = created.body.profile.id as string;
    expect(await state(reader)).toMatchObject({ step: 'analysis', profileId });

    // The worker finished: review.
    await h.prisma.websiteAnalysis.updateMany({
      where: { businessProfileId: profileId },
      data: { status: 'COMPLETED' },
    });
    await h.prisma.businessProfile.update({
      where: { id: profileId },
      data: { status: 'DRAFT', lastAnalyzedAt: new Date(), summary: 'Widgets for factories.' },
    });
    expect(await state()).toMatchObject({ step: 'review', profileId });

    // "Looks right": ICPs (generation starts automatically).
    expect((await member.client.post(ws(`/business-profiles/${profileId}/confirm`))).status).toBe(
      200,
    );
    expect(await state()).toMatchObject({ step: 'icps', activeIcpId: null });
    const icp = await h.prisma.icp.create({
      data: { workspaceId, businessProfileId: profileId, name: 'Plant managers', status: 'DRAFT' },
    });
    expect(await state()).toMatchObject({ step: 'icps' });

    // Activate: done, and the milestone is pending for the members who were there.
    const etag = (await member.client.get(ws(`/icps/${icp.id}`))).headers.etag as string;
    const activated = await member.client.post(ws(`/icps/${icp.id}/activate`), undefined, {
      'If-Match': etag,
    });
    expect(activated.status).toBe(200);
    const done = await state(member);
    expect(done).toMatchObject({ step: 'done', profileId, activeIcpId: icp.id });
    expect(done.milestones).toEqual([
      { key: 'FIRST_ICP_ACTIVATED', achievedAt: expect.any(String) },
    ]);
    const after = await owner.client.get(ws('/overview'));
    const doneHrefs = Object.fromEntries(
      after.body.checklist.map((i: { key: string; href: string }) => [i.key, i.href]),
    );
    expect(doneHrefs).toMatchObject({ analyze_website: 'business-profiles', activate_icp: 'icp' });
    expect(after.body.milestones).toHaveLength(1);
  });

  it('follows ?profile= and skips archived businesses by default', async () => {
    const created = await owner.client.post(
      ws('/business-profiles'),
      { name: 'Second Client', websiteUrl: site(), analyze: false },
      { 'Idempotency-Key': key() },
    );
    const secondId = created.body.profile.id as string;
    expect(await state()).toMatchObject({ step: 'review', profileId: secondId });

    const etag = (await owner.client.get(ws(`/business-profiles/${secondId}`))).headers
      .etag as string;
    const archived = await owner.client.post(
      ws(`/business-profiles/${secondId}/archive`),
      undefined,
      {
        'If-Match': etag,
      },
    );
    expect(archived.status).toBe(200);
    const fallback = await state();
    expect(fallback.profileId).not.toBe(secondId);
    expect(fallback.step).toBe('done');
    // An explicit id still shows it (read-only state of that business).
    expect(await state(owner, `?profile=${secondId}`)).toMatchObject({ profileId: secondId });
  });

  it('answers 404 for a business of another workspace and 400 for a malformed id', async () => {
    const theirs = await outsider.client.post(
      `/workspaces/${outsiderWorkspaceId}/business-profiles`,
      { name: 'Theirs', websiteUrl: site(), analyze: false },
      { 'Idempotency-Key': key() },
    );
    expect(theirs.status).toBe(201);
    const res = await owner.client.get(ws(`/onboarding?profile=${theirs.body.profile.id}`));
    expect(res.status).toBe(404);
    expect((await owner.client.get(ws('/onboarding?profile=nope'))).status).toBe(400);
  });
});

describe('milestones (shown once)', () => {
  it('is seen once per member, idempotently', async () => {
    expect((await state(member)).milestones).toHaveLength(1);
    const seen = await member.client.post(ws('/milestones/FIRST_ICP_ACTIVATED/seen'));
    expect(seen.status).toBe(204);
    expect((await member.client.post(ws('/milestones/FIRST_ICP_ACTIVATED/seen'))).status).toBe(204);
    expect((await state(member)).milestones).toEqual([]);
    expect(await h.prisma.userMilestone.count({ where: { workspaceId, userId: member.id } })).toBe(
      1,
    );
    // Others still get theirs, including Read-only members.
    expect((await state(admin)).milestones).toHaveLength(1);
    expect((await reader.client.post(ws('/milestones/FIRST_ICP_ACTIVATED/seen'))).status).toBe(204);
  });

  it('is never shown to someone who joined after it happened', async () => {
    const late = await h.addMember(owner.client, workspaceId, 'MEMBER', 'onb-late');
    expect((await state(late)).milestones).toEqual([]);
  });

  it('celebrates the first launch and the first meeting (PRD §9.2), the first ones only', async () => {
    const icp = await h.prisma.icp.findFirstOrThrow({ where: { workspaceId, status: 'ACTIVE' } });
    const launch = (name: string, launchedAt: Date | null) =>
      h.prisma.campaign.create({
        data: {
          workspaceId,
          businessProfileId: icp.businessProfileId,
          icpId: icp.id,
          name,
          launchedAt,
        },
      });
    const keys = async (user: TestUser) =>
      (await state(user)).milestones.map((m: { key: string }) => m.key);
    await launch('Still a draft', null);
    expect(await keys(admin)).toEqual(['FIRST_ICP_ACTIVATED']);

    // Two launches at the same moment are one milestone.
    const at = new Date();
    await Promise.all([launch('One', at), launch('Two', at)]);
    const meeting = { workspaceId, source: 'MANUAL' as const, startsAt: at, endsAt: at };
    await h.prisma.meeting.createMany({ data: [meeting, meeting] });
    expect(await keys(admin)).toEqual([
      'FIRST_ICP_ACTIVATED',
      'FIRST_CAMPAIGN_LAUNCHED',
      'FIRST_MEETING_BOOKED',
    ]);

    // Seen once, and never again for a later campaign.
    for (const key of ['FIRST_CAMPAIGN_LAUNCHED', 'FIRST_MEETING_BOOKED'])
      expect((await admin.client.post(ws(`/milestones/${key}/seen`))).status).toBe(204);
    await launch('Three', new Date());
    expect(await keys(admin)).toEqual(['FIRST_ICP_ACTIVATED']);
    // The other workspace has none of them, and cannot mark ours.
    const theirs = await outsider.client.get(`/workspaces/${outsiderWorkspaceId}/onboarding`);
    expect(theirs.body.milestones).toEqual([]);
    expect((await outsider.client.post(ws('/milestones/FIRST_MEETING_BOOKED/seen'))).status).toBe(
      404,
    );
  });

  it('rejects unknown milestones', async () => {
    expect((await owner.client.post(ws('/milestones/FIRST_MILLION/seen'))).status).toBe(400);
  });
});

describe('checklist dismissal (WS-08 AC2)', () => {
  it('is Owner-only', async () => {
    for (const user of [admin, member, reader]) {
      expect((await user.client.post(ws('/onboarding/dismiss'))).status).toBe(403);
      expect((await user.client.post(ws('/onboarding/restore'))).status).toBe(403);
    }
  });

  it('hides the checklist for everyone, audited once, and can be restored', async () => {
    expect((await owner.client.post(ws('/onboarding/dismiss'))).status).toBe(204);
    expect((await owner.client.post(ws('/onboarding/dismiss'))).status).toBe(204);
    expect((await member.client.get(ws('/overview'))).body.checklistDismissed).toBe(true);
    const audits = await h.prisma.auditLog.findMany({
      where: { workspaceId, action: 'workspace.onboarding_dismissed' },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorUserId: owner.id,
      targetType: 'workspace',
      targetId: workspaceId,
      metadata: {},
    });

    expect((await owner.client.post(ws('/onboarding/restore'))).status).toBe(204);
    expect((await member.client.get(ws('/overview'))).body.checklistDismissed).toBe(false);
    expect(
      await h.prisma.auditLog.count({
        where: { workspaceId, action: 'workspace.onboarding_restored' },
      }),
    ).toBe(1);
  });

  it('moves the workspace row version (a stale settings PATCH gets 412)', async () => {
    const before = await owner.client.get(ws(''));
    const stale = before.headers.etag as string;
    await owner.client.post(ws('/onboarding/dismiss'));
    const patch = await owner.client.patch(
      ws(''),
      { legalName: 'Onboarding Co Ltd' },
      {
        'If-Match': stale,
      },
    );
    expect(patch.status).toBe(412);
    await owner.client.post(ws('/onboarding/restore'));
  });
});

describe('cross-tenant isolation', () => {
  it('answers 404 on every route for another workspace', async () => {
    const other = `/workspaces/${outsiderWorkspaceId}`;
    expect((await owner.client.get(`${other}/onboarding`)).status).toBe(404);
    expect((await owner.client.post(`${other}/milestones/FIRST_ICP_ACTIVATED/seen`)).status).toBe(
      404,
    );
    expect((await owner.client.post(`${other}/onboarding/dismiss`)).status).toBe(404);
    expect((await owner.client.post(`${other}/onboarding/restore`)).status).toBe(404);
    expect(
      await h.prisma.userMilestone.count({ where: { workspaceId: outsiderWorkspaceId } }),
    ).toBe(0);
    const theirs = await h.prisma.workspace.findUniqueOrThrow({
      where: { id: outsiderWorkspaceId },
      select: { settings: true },
    });
    expect(theirs.settings).not.toHaveProperty('onboardingDismissedAt');
  });
});
