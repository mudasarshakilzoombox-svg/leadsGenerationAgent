/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD ICP-01 (generate, hints, auto after confirmation, credits), ICP-02 (edit), ICP-03
// (activate and version) for P1.3: versioning invariants, role matrix, cross-tenant 404s, audit.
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
let outsiderWorkspaceId: string;

const ws = (path = '') => `/workspaces/${workspaceId}${path}`;
const key = () => `icp-${randomBytes(8).toString('hex')}`;
const site = () => `${randomBytes(4).toString('hex')}-co.example`;

async function confirmedProfile(name = 'Icp Co'): Promise<string> {
  const created = await owner.client.post(
    ws('/business-profiles'),
    { name, websiteUrl: site(), analyze: false },
    { 'Idempotency-Key': key() },
  );
  const id = created.body.profile.id as string;
  await h.prisma.businessProfile.update({
    where: { id },
    data: { summary: 'We sell widgets to factories.', industriesServed: ['Manufacturing'] },
  });
  return id;
}

async function draftIcp(profileId: string, name = 'Factory buyers') {
  const icp = await h.prisma.icp.create({
    data: {
      workspaceId,
      businessProfileId: profileId,
      name,
      status: 'DRAFT',
      firmographics: {
        industries: ['Manufacturing'],
        employeeRanges: ['51-200'],
        countries: ['US'],
      },
      painPoints: ['Downtime'],
    },
  });
  await h.prisma.targetSegment.create({
    data: {
      workspaceId,
      icpId: icp.id,
      name: 'Plant manager',
      titleKeywords: ['Plant Manager'],
      seniorities: ['MANAGER'],
      departments: ['Operations'],
    },
  });
  return icp.id;
}

const etag = async (icpId: string, user = owner) =>
  (await user.client.get(ws(`/icps/${icpId}`))).headers.etag as string;

beforeAll(async () => {
  h = await Harness.create();
  owner = await h.verifiedUser('icp-owner');
  workspaceId = await h.createWorkspace(owner.client, 'Icp Agency');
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
  admin = await h.addMember(owner.client, workspaceId, 'ADMIN', 'icp-admin');
  member = await h.addMember(owner.client, workspaceId, 'MEMBER', 'icp-member');
  reader = await h.addMember(owner.client, workspaceId, 'READ_ONLY', 'icp-reader');
  outsider = await h.verifiedUser('icp-outsider');
  outsiderWorkspaceId = await h.createWorkspace(outsider.client, 'Outsider Co');
  await h.app.get(QueueRegistry).get(QUEUE_NAMES.ai).drain(true);
});
afterAll(async () => {
  await h?.app.get(QueueRegistry).get(QUEUE_NAMES.ai).drain(true);
  await h?.close();
});

describe('generating ICPs (ICP-01)', () => {
  let profileId: string;
  beforeAll(async () => {
    profileId = await confirmedProfile();
  });

  it('starts automatically when the profile is confirmed ("Looks right")', async () => {
    const confirm = await member.client.post(ws(`/business-profiles/${profileId}/confirm`));
    expect(confirm.status).toBe(200);
    const list = await reader.client.get(ws(`/business-profiles/${profileId}/icps`));
    expect(list.status).toBe(200);
    expect(list.body.latestGeneration).toMatchObject({
      trigger: 'AUTO',
      status: 'QUEUED',
      step: 'queued',
      credits: 0,
    });
    const job = await h.app
      .get(QueueRegistry)
      .get(QUEUE_NAMES.ai)
      .getJob(`icp_${list.body.latestGeneration.id}`);
    expect(job?.name).toBe(JOB_NAMES.icpGenerate);
    expect(job?.data).toMatchObject({
      workspaceId,
      entity: { type: 'icp_generation', id: list.body.latestGeneration.id },
    });
  });

  it('refuses a second generation while one runs, and before confirmation', async () => {
    const busy = await owner.client.post(
      ws(`/business-profiles/${profileId}/icp-generations`),
      {},
      { 'Idempotency-Key': key() },
    );
    expect(busy.status).toBe(409);
    const unconfirmed = (
      await owner.client.post(
        ws('/business-profiles'),
        { name: 'Draft Co', websiteUrl: site(), analyze: false },
        { 'Idempotency-Key': key() },
      )
    ).body.profile.id;
    const early = await owner.client.post(
      ws(`/business-profiles/${unconfirmed}/icp-generations`),
      {},
      { 'Idempotency-Key': key() },
    );
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('ILLEGAL_STATE_TRANSITION');
  });

  it('accepts hints, keeps them out of the job, and rejects unacceptable notes', async () => {
    await h.prisma.icpGeneration.updateMany({
      where: { businessProfileId: profileId },
      data: { status: 'COMPLETED' },
    });
    const bad = await owner.client.post(
      ws(`/business-profiles/${profileId}/icp-generations`),
      { hints: { notes: 'Write fake reviews for us' } },
      { 'Idempotency-Key': key() },
    );
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body.errors)).toContain('/hints/notes');
    const res = await member.client.post(
      ws(`/business-profiles/${profileId}/icp-generations`),
      {
        hints: {
          bestCustomers: ['Acme Steel'],
          countries: ['GB', 'DE'],
          dealSize: '$20k',
          notes: 'Mid-size plants',
        },
      },
      { 'Idempotency-Key': key() },
    );
    expect(res.status).toBe(202);
    expect(res.headers.location).toContain(`/icp-generations/${res.body.id}`);
    const stored = await h.prisma.icpGeneration.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(stored.hints).toMatchObject({ bestCustomers: ['Acme Steel'], countries: ['GB', 'DE'] });
    const job = await h.app.get(QueueRegistry).get(QUEUE_NAMES.ai).getJob(`icp_${res.body.id}`);
    expect(JSON.stringify(job?.data)).not.toContain('Acme Steel');
    const progress = await reader.client.get(ws(`/icp-generations/${res.body.id}`));
    expect(progress.body).toMatchObject({ status: 'QUEUED', trigger: 'MANUAL' });
  });

  it('charges 5 credits after the first three generations, refused when not reserved', async () => {
    await h.prisma.icpGeneration.updateMany({
      where: { businessProfileId: profileId },
      data: { status: 'COMPLETED' },
    });
    // Two completed so far: one more is free.
    expect(
      (await owner.client.get(ws(`/business-profiles/${profileId}/icps`))).body.nextGeneration,
    ).toEqual({ credits: 0, free: true, freeRemaining: 1 });
    const third = await owner.client.post(
      ws(`/business-profiles/${profileId}/icp-generations`),
      {},
      { 'Idempotency-Key': key() },
    );
    expect(third.body.credits).toBe(0);
    await h.prisma.icpGeneration.updateMany({
      where: { businessProfileId: profileId },
      data: { status: 'COMPLETED' },
    });
    const fourth = await owner.client.post(
      ws(`/business-profiles/${profileId}/icp-generations`),
      {},
      { 'Idempotency-Key': key() },
    );
    expect(fourth.status).toBe(202);
    expect(fourth.body.credits).toBe(5);
    await h.prisma.icpGeneration.updateMany({
      where: { businessProfileId: profileId },
      data: { status: 'COMPLETED' },
    });
    await h.prisma.creditGrant.updateMany({
      where: { workspaceId },
      data: { remainingMillicredits: 0n },
    });
    const refused = await owner.client.post(
      ws(`/business-profiles/${profileId}/icp-generations`),
      {},
      { 'Idempotency-Key': key() },
    );
    await h.prisma
      .$executeRaw`UPDATE credit_grants SET remaining_millicredits = granted_millicredits WHERE workspace_id = ${workspaceId}::uuid`;
    expect(refused.status).toBe(402);
    expect(refused.body).toMatchObject({ code: 'CREDITS_INSUFFICIENT', required: 5 });
  });
});

describe('editing, versioning and activation (ICP-02, ICP-03)', () => {
  let profileId: string;
  let v1: string;
  beforeAll(async () => {
    profileId = await confirmedProfile('Version Co');
    v1 = await draftIcp(profileId);
  });

  it('edits a draft in place with If-Match', async () => {
    expect((await owner.client.patch(ws(`/icps/${v1}`), { name: 'X' })).status).toBe(428);
    const tag = await etag(v1);
    const res = await member.client.patch(
      ws(`/icps/${v1}`),
      {
        name: 'Mid-size factories',
        firmographics: {
          industries: ['Manufacturing', 'Automotive'],
          employeeRanges: ['51-200'],
          revenueRanges: [],
          countries: ['US', 'MX'],
          technologies: [],
          keywords: [],
        },
      },
      { 'If-Match': tag },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: v1,
      version: 1,
      status: 'DRAFT',
      name: 'Mid-size factories',
      origin: 'USER',
    });
    expect(res.body.firmographics.countries).toEqual(['US', 'MX']);
    expect(
      (await owner.client.patch(ws(`/icps/${v1}`), { name: 'Late' }, { 'If-Match': tag })).status,
    ).toBe(412);
  });

  it('validates the vocabulary of user edits', async () => {
    const res = await owner.client.patch(
      ws(`/icps/${v1}`),
      {
        firmographics: {
          industries: ['Underwater basket weaving'],
          employeeRanges: [],
          revenueRanges: [],
          countries: ['XX'],
          technologies: [],
          keywords: [],
        },
      },
      { 'If-Match': await etag(v1) },
    );
    expect(res.status).toBe(400);
  });

  it('activates, then editing the active version creates v2 while v1 stays live', async () => {
    const activated = await admin.client.post(
      ws(`/icps/${v1}/activate`),
      {},
      { 'If-Match': await etag(v1) },
    );
    expect(activated.body).toMatchObject({ status: 'ACTIVE' });
    expect(activated.body.activatedAt).not.toBeNull();

    const edit = await member.client.patch(
      ws(`/icps/${v1}`),
      {
        painPoints: ['Downtime', 'Scrap rate'],
        personas: [
          {
            name: 'Plant manager',
            titleKeywords: ['Plant Manager', 'Operations Manager'],
            seniorities: ['MANAGER'],
            departments: ['Operations'],
            painPoints: [],
            goals: [],
          },
        ],
      },
      { 'If-Match': await etag(v1) },
    );
    expect(edit.status).toBe(200);
    expect(edit.headers.location).toContain(`/icps/${edit.body.id}`);
    expect(edit.body).toMatchObject({
      version: 2,
      status: 'DRAFT',
      previousVersionId: v1,
      lineageId: v1,
    });
    const v2 = edit.body.id as string;
    const v1Now = await owner.client.get(ws(`/icps/${v1}`));
    expect(v1Now.body).toMatchObject({ status: 'ACTIVE', draftVersionId: v2 });

    // A second edit of the active version points at the open draft.
    const again = await owner.client.patch(
      ws(`/icps/${v1}`),
      { name: 'Y' },
      { 'If-Match': await etag(v1) },
    );
    expect(again.status).toBe(409);
    expect(again.body.draftVersionId).toBe(v2);

    const compare = await reader.client.get(ws(`/icps/${v2}/compare`));
    expect(compare.body.previous).toMatchObject({ id: v1, version: 1 });
    expect(compare.body.changes.map((c: { field: string }) => c.field)).toEqual([
      'painPoints',
      'personas',
    ]);

    const activateV2 = await owner.client.post(
      ws(`/icps/${v2}/activate`),
      {},
      { 'If-Match': await etag(v2) },
    );
    expect(activateV2.body.status).toBe('ACTIVE');
    const versions = await reader.client.get(ws(`/icps/${v2}/versions`));
    expect(
      versions.body.data.map(
        (v: { version: number; status: string }) => `${v.version}:${v.status}`,
      ),
    ).toEqual(['2:ACTIVE', '1:ARCHIVED']);

    // Archived versions are read-only; activating one is a rollback.
    expect(
      (await owner.client.patch(ws(`/icps/${v1}`), { name: 'Z' }, { 'If-Match': await etag(v1) }))
        .status,
    ).toBe(409);
    const rollback = await owner.client.post(
      ws(`/icps/${v1}/activate`),
      {},
      { 'If-Match': await etag(v1) },
    );
    expect(rollback.body.status).toBe('ACTIVE');
    expect((await owner.client.get(ws(`/icps/${v2}`))).body.status).toBe('ARCHIVED');

    const audit = await h.prisma.auditLog.findMany({
      where: { workspaceId, action: { startsWith: 'icp.' } },
    });
    expect(new Set(audit.map((a) => a.action))).toEqual(
      new Set(['icp.generation_requested', 'icp.updated', 'icp.activated', 'icp.version_created']),
    );
    expect(JSON.stringify(audit)).not.toContain('Scrap rate');
  });

  it('enforces one ACTIVE version per lineage in the database', async () => {
    const lineage = (await h.prisma.icp.findUniqueOrThrow({ where: { id: v1 } })).lineageId;
    await expect(
      h.prisma.icp.create({
        data: {
          workspaceId,
          businessProfileId: profileId,
          name: 'Dup',
          status: 'ACTIVE',
          lineageId: lineage,
        },
      }),
    ).rejects.toThrow();
  });

  it('lists lineages with their newest and active versions', async () => {
    const list = await owner.client.get(ws(`/business-profiles/${profileId}/icps`));
    const lineage = list.body.data.find((l: { lineageId: string }) => l.lineageId === v1);
    expect(lineage).toMatchObject({ versions: 2, active: { id: v1, version: 1 } });
  });

  it('archives a draft, and archived profiles make their ICPs read-only', async () => {
    const draft = await draftIcp(profileId, 'Spare');
    const archived = await owner.client.post(
      ws(`/icps/${draft}/archive`),
      {},
      { 'If-Match': await etag(draft) },
    );
    expect(archived.body.status).toBe('ARCHIVED');
    const another = await draftIcp(profileId, 'Another');
    const profileTag = (await owner.client.get(ws(`/business-profiles/${profileId}`))).headers
      .etag as string;
    await owner.client.post(
      ws(`/business-profiles/${profileId}/archive`),
      {},
      { 'If-Match': profileTag },
    );
    const blocked = await owner.client.patch(
      ws(`/icps/${another}`),
      { name: 'Nope' },
      { 'If-Match': await etag(another) },
    );
    expect(blocked.status).toBe(409);
  });
});

describe('permissions and tenancy', () => {
  let profileId: string;
  let icpId: string;
  beforeAll(async () => {
    profileId = await confirmedProfile('Perm Co');
    await owner.client.post(ws(`/business-profiles/${profileId}/confirm`));
    icpId = await draftIcp(profileId);
  });

  it('lets Read-only read but not write', async () => {
    const tag = await etag(icpId, reader);
    expect((await reader.client.get(ws(`/icps/${icpId}/versions`))).status).toBe(200);
    expect(
      (await reader.client.patch(ws(`/icps/${icpId}`), { name: 'R' }, { 'If-Match': tag })).status,
    ).toBe(403);
    expect(
      (await reader.client.post(ws(`/icps/${icpId}/activate`), {}, { 'If-Match': tag })).status,
    ).toBe(403);
    expect(
      (await reader.client.post(ws(`/icps/${icpId}/archive`), {}, { 'If-Match': tag })).status,
    ).toBe(403);
    expect(
      (
        await reader.client.post(
          ws(`/business-profiles/${profileId}/icp-generations`),
          {},
          { 'Idempotency-Key': key() },
        )
      ).status,
    ).toBe(403);
  });

  it('returns 404 to another workspace on every route', async () => {
    const tag = await etag(icpId);
    const generation = (await owner.client.get(ws(`/business-profiles/${profileId}/icps`))).body
      .latestGeneration.id as string;
    const calls = [
      outsider.client.get(ws(`/business-profiles/${profileId}/icps`)),
      outsider.client.post(
        ws(`/business-profiles/${profileId}/icp-generations`),
        {},
        { 'Idempotency-Key': key() },
      ),
      outsider.client.get(ws(`/icp-generations/${generation}`)),
      outsider.client.get(ws(`/icps/${icpId}`)),
      outsider.client.patch(ws(`/icps/${icpId}`), { name: 'X' }, { 'If-Match': tag }),
      outsider.client.post(ws(`/icps/${icpId}/activate`), {}, { 'If-Match': tag }),
      outsider.client.post(ws(`/icps/${icpId}/archive`), {}, { 'If-Match': tag }),
      outsider.client.get(ws(`/icps/${icpId}/versions`)),
      outsider.client.get(ws(`/icps/${icpId}/compare`)),
    ];
    for (const res of await Promise.all(calls)) expect(res.status).toBe(404);
    const own = `/workspaces/${outsiderWorkspaceId}`;
    expect((await outsider.client.get(`${own}/icps/${icpId}`)).status).toBe(404);
    expect((await outsider.client.get(`${own}/icp-generations/${generation}`)).status).toBe(404);
    expect((await outsider.client.get(`${own}/business-profiles/${profileId}/icps`)).status).toBe(
      404,
    );
  });
});
