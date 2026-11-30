/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD BIZ-04 (offerings), BIZ-05 (brand voice) and BIZ-06 (several profiles within the plan
// limit, archive to free a slot) for P1.2: role matrix, cross-tenant 404s, If-Match, audit.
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
const site = () => `${randomBytes(4).toString('hex')}-co.example`;
const key = () => `pe-${randomBytes(8).toString('hex')}`;

async function manualProfile(user: TestUser, wsId = workspaceId, name = 'Profile') {
  const res = await user.client.post(
    `/workspaces/${wsId}/business-profiles`,
    { name, websiteUrl: site(), analyze: false },
    { 'Idempotency-Key': key() },
  );
  return res;
}
async function etag(profileId: string, wsId = workspaceId, user = owner) {
  return (await user.client.get(`/workspaces/${wsId}/business-profiles/${profileId}`)).headers
    .etag as string;
}

beforeAll(async () => {
  h = await Harness.create();
  owner = await h.verifiedUser('pe-owner');
  workspaceId = await h.createWorkspace(owner.client, 'Agency Co');
  await h.allowSeats(workspaceId, 10);
  admin = await h.addMember(owner.client, workspaceId, 'ADMIN', 'pe-admin');
  member = await h.addMember(owner.client, workspaceId, 'MEMBER', 'pe-member');
  reader = await h.addMember(owner.client, workspaceId, 'READ_ONLY', 'pe-reader');
  outsider = await h.verifiedUser('pe-outsider');
  outsiderWorkspaceId = await h.createWorkspace(outsider.client, 'Outsider Co');
  // The agency plan allows 15 profiles; test the boundary with 2.
  await h.prisma.workspace.update({ where: { id: workspaceId }, data: { planKey: 'agency' } });
  await h.prisma.entitlement.create({
    data: {
      workspaceId,
      key: 'businessProfiles',
      value: 2n,
      source: 'OVERRIDE',
      reason: 'integration test',
    },
  });
});
afterAll(async () => {
  await h?.app.get(QueueRegistry).get(QUEUE_NAMES.website).drain(true);
  await h?.close();
});

describe('several profiles within the plan limit (BIZ-06)', () => {
  let first: string;
  let second: string;

  it('lists profiles with usage, blocks at the limit and frees a slot on archive', async () => {
    first = (await manualProfile(owner, workspaceId, 'Alpha')).body.profile.id;
    second = (await manualProfile(admin, workspaceId, 'Beta')).body.profile.id;
    const list = await reader.client.get(ws('/business-profiles'));
    expect(list.status).toBe(200);
    expect(list.body.usage).toEqual({ used: 2, limit: 2 });
    expect(list.body.data.map((p: { name: string }) => p.name)).toEqual(['Alpha', 'Beta']);

    const blocked = await manualProfile(member, workspaceId, 'Gamma');
    expect(blocked.status).toBe(402);
    expect(blocked.body).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      limit: { key: 'businessProfiles', used: 2, limit: 2 },
    });

    expect((await owner.client.post(ws(`/business-profiles/${second}/archive`))).status).toBe(428);
    const archived = await owner.client.post(
      ws(`/business-profiles/${second}/archive`),
      {},
      { 'If-Match': await etag(second) },
    );
    expect(archived.status).toBe(200);
    expect(archived.body.archivedAt).not.toBeNull();
    expect((await reader.client.get(ws('/business-profiles'))).body.usage.used).toBe(1);
    const archivedList = await reader.client.get(ws('/business-profiles?archived=true'));
    expect(archivedList.body.data.map((p: { id: string }) => p.id)).toEqual([second]);

    // Archived profiles leave the project switcher and Project docs.
    const projects = await owner.client.get(ws('/projects'));
    expect(projects.body.data.map((p: { id: string }) => p.id)).not.toContain(second);
    const icps = await owner.client.get(ws('/icps'));
    expect(icps.body.profiles.map((p: { id: string }) => p.id)).not.toContain(second);

    const third = await manualProfile(member, workspaceId, 'Gamma');
    expect(third.status).toBe(201);
  });

  it('refuses to restore over the limit, then restores once a slot is free', async () => {
    const over = await owner.client.post(
      ws(`/business-profiles/${second}/unarchive`),
      {},
      { 'If-Match': await etag(second) },
    );
    expect(over.status).toBe(402);
    expect(over.body).toMatchObject({ code: 'QUOTA_EXCEEDED', limit: { used: 2, limit: 2 } });

    await owner.client.post(
      ws(`/business-profiles/${first}/archive`),
      {},
      { 'If-Match': await etag(first) },
    );
    const restored = await admin.client.post(
      ws(`/business-profiles/${second}/unarchive`),
      {},
      { 'If-Match': await etag(second) },
    );
    expect(restored.status).toBe(200);
    expect(restored.body.archivedAt).toBeNull();
    const audit = await h.prisma.auditLog.findMany({
      where: { workspaceId, targetId: second, action: { startsWith: 'business_profile.' } },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['business_profile.archived', 'business_profile.unarchived']),
    );
  });

  it('makes archived profiles read-only (409)', async () => {
    const tag = await etag(first);
    expect(
      (
        await owner.client.patch(
          ws(`/business-profiles/${first}`),
          { name: 'X' },
          { 'If-Match': tag },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await owner.client.post(
          ws(`/business-profiles/${first}/analyze`),
          {},
          { 'Idempotency-Key': key() },
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await owner.client.post(ws(`/business-profiles/${first}/offerings`), {
          name: 'X',
          type: 'SERVICE',
        })
      ).status,
    ).toBe(409);
    expect((await owner.client.post(ws(`/business-profiles/${first}/confirm`))).status).toBe(409);
    expect((await owner.client.get(ws(`/business-profiles/${first}`))).status).toBe(200);
  });
});

describe('name and brand voice (BIZ-05)', () => {
  let profileId: string;
  beforeAll(async () => {
    await h.prisma.entitlement.updateMany({
      where: { workspaceId, key: 'businessProfiles' },
      data: { value: 50n },
    });
    profileId = (await manualProfile(owner, workspaceId, 'Voice Co')).body.profile.id;
  });

  it('saves the name and brand voice with If-Match, field names only in the audit log', async () => {
    const tag = await etag(profileId);
    const res = await member.client.patch(
      ws(`/business-profiles/${profileId}`),
      {
        name: 'Voice & Co',
        toneOfVoice: { description: 'Warm and direct', traits: ['warm', 'direct'] },
        brandVoice: {
          avoidPhrases: ['synergy', 'game-changer'],
          preferredCta: 'Book a 15-minute call',
          signature: 'Ana\nVoice & Co',
        },
      },
      { 'If-Match': tag },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      name: 'Voice & Co',
      toneOfVoice: { description: 'Warm and direct', traits: ['warm', 'direct'] },
      brandVoice: {
        avoidPhrases: ['synergy', 'game-changer'],
        preferredCta: 'Book a 15-minute call',
        signature: 'Ana\nVoice & Co',
      },
      editedFields: ['toneOfVoice'],
    });
    expect(res.headers.etag).not.toBe(tag);
    const stale = await owner.client.patch(
      ws(`/business-profiles/${profileId}`),
      { name: 'Late' },
      { 'If-Match': tag },
    );
    expect(stale.status).toBe(412);
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId, targetId: profileId, action: 'business_profile.updated' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit?.metadata).toEqual({
      fields:
        'name,toneOfVoice,brandVoice.avoidPhrases,brandVoice.preferredCta,brandVoice.signature',
    });
    expect(JSON.stringify(audit)).not.toContain('synergy');
  });

  it('validates with field pointers', async () => {
    const res = await owner.client.patch(
      ws(`/business-profiles/${profileId}`),
      { brandVoice: { signature: 'x'.repeat(1001) } },
      { 'If-Match': await etag(profileId) },
    );
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.errors)).toContain('/brandVoice/signature');
  });
});

describe('offerings (BIZ-04)', () => {
  let profileId: string;
  const offerings = (pid = profileId) => `/business-profiles/${pid}/offerings`;

  beforeAll(async () => {
    profileId = (await manualProfile(owner, workspaceId, 'Offer Co')).body.profile.id;
  });

  it('adds, edits, archives, restores and reorders offerings', async () => {
    const a = await member.client.post(ws(offerings()), {
      name: 'Audit',
      type: 'SERVICE',
      description: 'A full audit.',
      keyFeatures: ['Report in 5 days'],
      targetCustomerNotes: 'Ops leaders',
    });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({
      name: 'Audit',
      origin: 'USER',
      archived: false,
      sortOrder: 0,
      targetCustomerNotes: 'Ops leaders',
    });
    const b = (await member.client.post(ws(offerings()), { name: 'Platform', type: 'PRODUCT' }))
      .body;
    const c = (await member.client.post(ws(offerings()), { name: 'Training', type: 'SERVICE' }))
      .body;
    expect(b.sortOrder).toBe(1);

    const edited = await admin.client.patch(ws(`${offerings()}/${b.id}`), {
      description: 'Self-serve platform',
      useCases: ['Monthly reporting'],
    });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({
      description: 'Self-serve platform',
      useCases: ['Monthly reporting'],
    });

    const archived = await owner.client.patch(ws(`${offerings()}/${c.id}`), { archived: true });
    expect(archived.body.archived).toBe(true);

    const order = await owner.client.put(ws(`${offerings()}/order`), { ids: [b.id, a.body.id] });
    expect(order.status).toBe(200);
    expect(order.body.data.map((o: { name: string }) => o.name)).toEqual([
      'Platform',
      'Audit',
      'Training',
    ]);

    const stale = await owner.client.put(ws(`${offerings()}/order`), { ids: [b.id] });
    expect(stale.status).toBe(422);
    const dup = await owner.client.put(ws(`${offerings()}/order`), { ids: [b.id, b.id] });
    expect(dup.status).toBe(422);

    const restored = await owner.client.patch(ws(`${offerings()}/${c.id}`), { archived: false });
    expect(restored.body.archived).toBe(false);
    const detail = await owner.client.get(ws(`/business-profiles/${profileId}`));
    expect(
      detail.body.offerings.map(
        (o: { name: string; archived: boolean }) => `${o.name}:${o.archived}`,
      ),
    ).toEqual(['Platform:false', 'Audit:false', 'Training:false']);

    const audit = await h.prisma.auditLog.findMany({
      where: { workspaceId, action: { startsWith: 'offering.' } },
    });
    expect(new Set(audit.map((x) => x.action))).toEqual(
      new Set([
        'offering.created',
        'offering.updated',
        'offering.archived',
        'offering.unarchived',
        'offering.reordered',
      ]),
    );
    expect(JSON.stringify(audit)).not.toContain('Self-serve');
  });

  it("turns an edited AI offering into the user's, so re-analysis keeps it", async () => {
    const ai = await h.prisma.offering.create({
      data: {
        workspaceId,
        businessProfileId: profileId,
        type: 'PRODUCT',
        name: 'AI Found',
        origin: 'AI',
        sortOrder: 10,
      },
    });
    const res = await owner.client.patch(ws(`${offerings()}/${ai.id}`), { name: 'Our Real Name' });
    expect(res.body).toMatchObject({ name: 'Our Real Name', origin: 'USER' });
  });

  it('validates offering input with field pointers', async () => {
    const res = await owner.client.post(ws(offerings()), {
      name: '',
      type: 'GADGET',
      keyFeatures: Array(9).fill('x'),
    });
    expect(res.status).toBe(400);
    const pointers = (res.body.errors as Array<{ pointer: string }>).map((e) => e.pointer);
    expect(pointers).toEqual(expect.arrayContaining(['/name', '/type', '/keyFeatures']));
  });

  it('applies the role matrix: Read-only cannot change offerings', async () => {
    const o = (await owner.client.post(ws(offerings()), { name: 'Matrix', type: 'SERVICE' })).body;
    expect((await reader.client.post(ws(offerings()), { name: 'R', type: 'SERVICE' })).status).toBe(
      403,
    );
    expect((await reader.client.patch(ws(`${offerings()}/${o.id}`), { name: 'R' })).status).toBe(
      403,
    );
    expect((await reader.client.put(ws(`${offerings()}/order`), { ids: [o.id] })).status).toBe(403);
    const tag = await etag(profileId, workspaceId, reader);
    expect(
      (
        await reader.client.post(
          ws(`/business-profiles/${profileId}/archive`),
          {},
          { 'If-Match': tag },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await reader.client.post(
          ws(`/business-profiles/${profileId}/unarchive`),
          {},
          { 'If-Match': tag },
        )
      ).status,
    ).toBe(403);
    expect((await reader.client.get(ws('/business-profiles'))).status).toBe(200);
  });

  it('returns 404 across tenants and across profiles', async () => {
    const o = (await owner.client.post(ws(offerings()), { name: 'Tenant', type: 'SERVICE' })).body;
    const tag = await etag(profileId);
    const calls = [
      outsider.client.get(ws('/business-profiles')),
      outsider.client.post(ws(`/business-profiles/${profileId}/archive`), {}, { 'If-Match': tag }),
      outsider.client.post(
        ws(`/business-profiles/${profileId}/unarchive`),
        {},
        { 'If-Match': tag },
      ),
      outsider.client.post(ws(offerings()), { name: 'X', type: 'SERVICE' }),
      outsider.client.patch(ws(`${offerings()}/${o.id}`), { name: 'X' }),
      outsider.client.put(ws(`${offerings()}/order`), { ids: [o.id] }),
    ];
    for (const res of await Promise.all(calls)) expect(res.status).toBe(404);

    // Through the outsider's own workspace: ids from another tenant are not found.
    const own = `/workspaces/${outsiderWorkspaceId}`;
    expect(
      (
        await outsider.client.patch(`${own}/business-profiles/${profileId}/offerings/${o.id}`, {
          name: 'X',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await outsider.client.post(`${own}/business-profiles/${profileId}/offerings`, {
          name: 'X',
          type: 'SERVICE',
        })
      ).status,
    ).toBe(404);
    // An offering of another profile in the same workspace is not found under this one.
    const other = (await manualProfile(owner, workspaceId, 'Other Co')).body.profile.id;
    expect(
      (await owner.client.patch(ws(`/business-profiles/${other}/offerings/${o.id}`), { name: 'X' }))
        .status,
    ).toBe(404);
  });
});
