/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD BIZ-01 (create profile), BIZ-02 (analysis request, progress, credits) and BIZ-03 (review
// edits marked "edited", confirm). The worker side (crawl, extract, merge) is covered in
// apps/worker/test/integration/website-analyst.int.test.ts.
import { randomBytes } from 'node:crypto';
import { JOB_NAMES, QUEUE_NAMES } from '@lga/contracts';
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

const key = () => `bp-${randomBytes(8).toString('hex')}`;
const ws = (path = '') => `/workspaces/${workspaceId}${path}`;
const site = () => `${randomBytes(4).toString('hex')}-co.example`;

async function create(user: TestUser, body: Record<string, unknown>) {
  return user.client.post(ws('/business-profiles'), body, { 'Idempotency-Key': key() });
}

/** What the worker does when an analysis finishes: COMPLETED and a profile ready for review. */
async function completeAnalysis(profileId: string, analysisId: string) {
  await h.prisma.websiteAnalysis.update({
    where: { id: analysisId },
    data: { status: 'COMPLETED', finishedAt: new Date() },
  });
  await h.prisma.businessProfile.update({
    where: { id: profileId },
    data: { status: 'DRAFT', lastAnalyzedAt: new Date(), summary: 'We make widgets.' },
  });
}

async function allowProfiles(id: string, count: number) {
  await h.prisma.entitlement.create({
    data: {
      workspaceId: id,
      key: 'businessProfiles',
      value: BigInt(count),
      source: 'OVERRIDE',
      reason: 'integration test',
    },
  });
}

beforeAll(async () => {
  h = await Harness.create();
  owner = await h.verifiedUser('bp-owner');
  workspaceId = await h.createWorkspace(owner.client, 'Profiles Co');
  await h.allowSeats(workspaceId, 10);
  await allowProfiles(workspaceId, 50);
  admin = await h.addMember(owner.client, workspaceId, 'ADMIN', 'bp-admin');
  member = await h.addMember(owner.client, workspaceId, 'MEMBER', 'bp-member');
  reader = await h.addMember(owner.client, workspaceId, 'READ_ONLY', 'bp-reader');
  outsider = await h.verifiedUser('bp-outsider');
  await h.createWorkspace(outsider.client, 'Outsider Co');
  await h.app.get(QueueRegistry).get(QUEUE_NAMES.website).drain(true);
});
afterAll(async () => {
  await h?.app.get(QueueRegistry).get(QUEUE_NAMES.website).drain(true);
  await h?.close();
});

describe('creating a business profile (BIZ-01, BIZ-02)', () => {
  it('creates the profile, queues the analysis after commit and points at its progress (202)', async () => {
    const domain = site();
    const res = await create(owner, { name: 'Acme', websiteUrl: `${domain}/about/` });
    expect(res.status).toBe(202);
    expect(res.headers.location).toBe(
      `/api/v1/workspaces/${workspaceId}/analysis-runs/${res.body.analysis.id}`,
    );
    expect(res.body.profile).toMatchObject({
      name: 'Acme',
      websiteUrl: `https://${domain}/about`,
      domain,
      status: 'ANALYZING',
      editedFields: [],
      nextAnalysis: { credits: 0, free: true },
    });
    expect(res.body.analysis).toMatchObject({
      status: 'QUEUED',
      step: 'queued',
      source: 'CRAWL',
      maxPages: 25,
      credits: 0,
      options: [],
    });

    const job = await h.app
      .get(QueueRegistry)
      .get(QUEUE_NAMES.website)
      .getJob(`crawl_${res.body.analysis.id}`);
    expect(job?.name).toBe(JOB_NAMES.websiteCrawl);
    // IDs only in the payload (AGENTS.md rule 6).
    expect(job?.data).toMatchObject({
      workspaceId,
      entity: { type: 'website_analysis', id: res.body.analysis.id },
    });
    expect(JSON.stringify(job?.data)).not.toContain(domain);

    const run = await h.prisma.agentRun.findFirst({ where: { entityId: res.body.analysis.id } });
    expect(run).toMatchObject({ agentType: 'WEBSITE_ANALYST', status: 'QUEUED' });
    const audit = await h.prisma.auditLog.findMany({
      where: { workspaceId, targetId: { in: [res.body.profile.id, res.body.analysis.id] } },
    });
    expect(audit.map((a) => a.action).sort()).toEqual([
      'business_profile.analysis_requested',
      'business_profile.created',
    ]);
  });

  it('creates a profile for manual entry without an analysis (201)', async () => {
    const res = await create(owner, {
      name: 'Manual',
      websiteUrl: `https://${site()}`,
      analyze: false,
    });
    expect(res.status).toBe(201);
    expect(res.body.profile.status).toBe('DRAFT');
    expect(res.body.analysis).toBeNull();
  });

  it.each([
    ['http://localhost:3000'],
    ['https://10.0.0.1'],
    ['https://93.184.216.34'],
    ['ftp://files.example.com'],
    ['https://intranet'],
  ])('rejects %s with a 422 on /websiteUrl', async (websiteUrl) => {
    const res = await create(owner, { name: 'Bad', websiteUrl });
    expect(res.status).toBe(422);
    expect(res.body.errors?.[0]?.pointer).toBe('/websiteUrl');
  });

  it('refuses a second profile for the same site (409)', async () => {
    const domain = site();
    expect((await create(owner, { name: 'One', websiteUrl: domain, analyze: false })).status).toBe(
      201,
    );
    const dup = await create(owner, {
      name: 'Two',
      websiteUrl: `https://www.${domain}/`,
      analyze: false,
    });
    expect(dup.status).toBe(409);
  });

  it('enforces the plan limit on business profiles (402 with the limit)', async () => {
    const other = await h.verifiedUser('bp-limit');
    const id = await h.createWorkspace(other.client, 'Trial Co');
    const first = await other.client.post(
      `/workspaces/${id}/business-profiles`,
      { name: 'A', websiteUrl: site(), analyze: false },
      { 'Idempotency-Key': key() },
    );
    expect(first.status).toBe(201);
    const second = await other.client.post(
      `/workspaces/${id}/business-profiles`,
      { name: 'B', websiteUrl: site(), analyze: false },
      { 'Idempotency-Key': key() },
    );
    expect(second.status).toBe(402);
    expect(second.body).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      limit: { key: 'businessProfiles', used: 1, limit: 1 },
    });
  });

  it('replays an Idempotency-Key instead of creating twice', async () => {
    const k = key();
    const body = { name: 'Replay', websiteUrl: site(), analyze: false };
    const a = await owner.client.post(ws('/business-profiles'), body, { 'Idempotency-Key': k });
    const b = await owner.client.post(ws('/business-profiles'), body, { 'Idempotency-Key': k });
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.body.profile.id).toBe(a.body.profile.id);
    expect(await h.prisma.businessProfile.count({ where: { workspaceId, name: 'Replay' } })).toBe(
      1,
    );
  });

  it('requires a verified email', async () => {
    const { email, password } = await h.signup('bp-unverified');
    const client = h.client();
    await client.post('/auth/login', { email, password });
    const created = await client.post('/workspaces', { name: 'Unverified Co' });
    h.trackWorkspace(created.body.id);
    const res = await client.post(
      `/workspaces/${created.body.id}/business-profiles`,
      { name: 'X', websiteUrl: site() },
      { 'Idempotency-Key': key() },
    );
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('EMAIL_NOT_VERIFIED');
  });
});

describe('progress, review and re-analysis (BIZ-02 AC2/AC4, BIZ-03)', () => {
  let profileId: string;
  let analysisId: string;

  beforeAll(async () => {
    const res = await create(owner, { name: 'Review Co', websiteUrl: site() });
    profileId = res.body.profile.id;
    analysisId = res.body.analysis.id;
  });

  it('reports progress from the database', async () => {
    await h.prisma.websiteAnalysis.update({
      where: { id: analysisId },
      data: { status: 'CRAWLING', pagesDiscovered: 12, pagesFetched: 5 },
    });
    const res = await reader.client.get(ws(`/analysis-runs/${analysisId}`));
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({
      status: 'CRAWLING',
      step: 'reading',
      pagesDiscovered: 12,
      pagesFetched: 5,
      maxPages: 25,
    });
  });

  it('refuses a second analysis while one runs, and confirming before review', async () => {
    const again = await owner.client.post(
      ws(`/business-profiles/${profileId}/analyze`),
      {},
      { 'Idempotency-Key': key() },
    );
    expect(again.status).toBe(409);
    const confirm = await owner.client.post(ws(`/business-profiles/${profileId}/confirm`));
    expect(confirm.status).toBe(409);
    expect(confirm.body.code).toBe('ILLEGAL_STATE_TRANSITION');
  });

  it('marks review edits as edited, with ETag / If-Match', async () => {
    await completeAnalysis(profileId, analysisId);
    const get = await owner.client.get(ws(`/business-profiles/${profileId}`));
    expect(get.status).toBe(200);
    expect(get.body.nextAnalysis).toEqual({ credits: 20, free: false });
    const etag = get.headers.etag as string;
    expect(etag).toBe(`W/"${get.body.rowVersion}"`);

    expect(
      (await owner.client.patch(ws(`/business-profiles/${profileId}`), { summary: 'x' })).status,
    ).toBe(428);
    const patch = await member.client.patch(
      ws(`/business-profiles/${profileId}`),
      {
        summary: 'We make the best widgets.',
        industriesServed: ['Manufacturing'],
        proofPoints: [{ text: 'Used by 40 factories', kind: 'metric', sourceUrl: null }],
      },
      { 'If-Match': etag },
    );
    expect(patch.status).toBe(200);
    expect(patch.body.editedFields.sort()).toEqual(['industriesServed', 'proofPoints', 'summary']);
    expect(patch.body.summary).toBe('We make the best widgets.');
    const stale = await owner.client.patch(
      ws(`/business-profiles/${profileId}`),
      { summary: 'y' },
      { 'If-Match': etag },
    );
    expect(stale.status).toBe(412);

    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId, targetId: profileId, action: 'business_profile.updated' },
    });
    expect(audit?.metadata).toEqual({ fields: 'summary,industriesServed,proofPoints' });
    expect(JSON.stringify(audit)).not.toContain('best widgets');
  });

  it('validates edits with field pointers and refuses unknown fields', async () => {
    const get = await owner.client.get(ws(`/business-profiles/${profileId}`));
    const res = await owner.client.patch(
      ws(`/business-profiles/${profileId}`),
      { status: 'READY' },
      { 'If-Match': get.headers.etag as string },
    );
    expect(res.status).toBe(400);
  });

  it('re-analyses for 20 credits reserved in the ledger, keeping the profile reviewable', async () => {
    const res = await owner.client.post(
      ws(`/business-profiles/${profileId}/analyze`),
      {},
      { 'Idempotency-Key': key() },
    );
    expect(res.status).toBe(202);
    expect(res.headers.location).toContain(`/analysis-runs/${res.body.id}`);
    expect(res.body).toMatchObject({ status: 'QUEUED', credits: 20 });
    const row = await h.prisma.websiteAnalysis.findUniqueOrThrow({ where: { id: res.body.id } });
    const reservation = await h.prisma.usageLedger.findUniqueOrThrow({
      where: { id: row.creditReservationId! },
    });
    expect(reservation).toMatchObject({
      workspaceId,
      metric: 'CREDITS',
      action: 'WEBSITE_ANALYSIS',
      quantity: 20_000n,
      status: 'RESERVED',
      idempotencyKey: `website-analysis_${res.body.id}`,
      referenceType: 'website_analysis',
      referenceId: res.body.id,
    });
    const profile = await h.prisma.businessProfile.findUniqueOrThrow({ where: { id: profileId } });
    expect(profile.status).toBe('DRAFT');
    await completeAnalysis(profileId, res.body.id);
  });

  it('refuses a priced re-analysis when credits cannot be reserved (402), leaving nothing behind', async () => {
    // Drain the trial credits (the previous test's 20 are still held).
    await h.prisma.creditGrant.updateMany({
      where: { workspaceId },
      data: { remainingMillicredits: 0n },
    });
    const before = await h.prisma.websiteAnalysis.count({
      where: { businessProfileId: profileId },
    });
    const res = await owner.client.post(
      ws(`/business-profiles/${profileId}/analyze`),
      {},
      { 'Idempotency-Key': key() },
    );
    await h.prisma
      .$executeRaw`UPDATE credit_grants SET remaining_millicredits = granted_millicredits WHERE workspace_id = ${workspaceId}::uuid`;
    expect(res.status).toBe(402);
    expect(res.body).toMatchObject({
      code: 'CREDITS_INSUFFICIENT',
      required: 20,
      available: 0,
    });
    expect(await h.prisma.websiteAnalysis.count({ where: { businessProfileId: profileId } })).toBe(
      before,
    );
  });

  it('analyses pasted text as one page and queues the extraction directly', async () => {
    const text = 'Review Co makes industrial widgets for factories across Europe. '.repeat(5);
    const short = await owner.client.post(
      ws(`/business-profiles/${profileId}/analyze`),
      { pastedText: 'too short' },
      { 'Idempotency-Key': key() },
    );
    expect(short.status).toBe(400);
    const res = await owner.client.post(
      ws(`/business-profiles/${profileId}/analyze`),
      { pastedText: text },
      { 'Idempotency-Key': key() },
    );
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ source: 'PASTED_TEXT', maxPages: 1 });
    const pages = await h.prisma.crawledPage.findMany({ where: { analysisId: res.body.id } });
    expect(pages).toHaveLength(1);
    const job = await h.app
      .get(QueueRegistry)
      .get(QUEUE_NAMES.website)
      .getJob(`extract_${res.body.id}`);
    expect(job?.name).toBe(JOB_NAMES.websiteExtract);
    await completeAnalysis(profileId, res.body.id);
  });

  it('confirms the reviewed profile ("Looks right"), idempotently', async () => {
    const res = await admin.client.post(ws(`/business-profiles/${profileId}/confirm`));
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('READY');
    expect(
      (await owner.client.post(ws(`/business-profiles/${profileId}/confirm`))).body.status,
    ).toBe('READY');
  });
});

describe('permissions and tenancy', () => {
  let profileId: string;
  let analysisId: string;

  beforeAll(async () => {
    const res = await create(admin, { name: 'Perm Co', websiteUrl: site() });
    expect(res.status).toBe(202);
    profileId = res.body.profile.id;
    analysisId = res.body.analysis.id;
  });

  it('lets Owner, Admin and Member create; Read-only cannot write but can read', async () => {
    expect((await create(member, { name: 'M', websiteUrl: site(), analyze: false })).status).toBe(
      201,
    );
    expect((await create(reader, { name: 'R', websiteUrl: site(), analyze: false })).status).toBe(
      403,
    );
    expect((await reader.client.get(ws(`/business-profiles/${profileId}`))).status).toBe(200);
    const etag = (await reader.client.get(ws(`/business-profiles/${profileId}`))).headers
      .etag as string;
    expect(
      (
        await reader.client.patch(
          ws(`/business-profiles/${profileId}`),
          { summary: 'x' },
          { 'If-Match': etag },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await reader.client.post(
          ws(`/business-profiles/${profileId}/analyze`),
          {},
          { 'Idempotency-Key': key() },
        )
      ).status,
    ).toBe(403);
    expect((await reader.client.post(ws(`/business-profiles/${profileId}/confirm`))).status).toBe(
      403,
    );
  });

  it('returns 404 to another workspace on every route', async () => {
    const etag = (await owner.client.get(ws(`/business-profiles/${profileId}`))).headers
      .etag as string;
    const calls = [
      outsider.client.post(
        ws('/business-profiles'),
        { name: 'X', websiteUrl: site() },
        { 'Idempotency-Key': key() },
      ),
      outsider.client.get(ws(`/business-profiles/${profileId}`)),
      outsider.client.patch(
        ws(`/business-profiles/${profileId}`),
        { summary: 'x' },
        { 'If-Match': etag },
      ),
      outsider.client.post(
        ws(`/business-profiles/${profileId}/analyze`),
        {},
        { 'Idempotency-Key': key() },
      ),
      outsider.client.post(ws(`/business-profiles/${profileId}/confirm`)),
      outsider.client.get(ws(`/analysis-runs/${analysisId}`)),
    ];
    for (const res of await Promise.all(calls)) expect(res.status).toBe(404);
  });

  it("does not find another workspace's profile through the outsider's own workspace", async () => {
    const own = (await outsider.client.get('/workspaces')).body.data[0].workspace.id as string;
    const res = await outsider.client.get(`/workspaces/${own}/business-profiles/${profileId}`);
    expect(res.status).toBe(404);
    const run = await outsider.client.get(`/workspaces/${own}/analysis-runs/${analysisId}`);
    expect(run.status).toBe(404);
  });
});
