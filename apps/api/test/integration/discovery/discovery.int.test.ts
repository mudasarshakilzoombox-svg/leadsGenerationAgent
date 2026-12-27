/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD DISC-02 (plan from an active ICP, estimate, confirmation above 500) and DISC-03 (start,
// cancel, progress, run history, "View leads") for P2.3, against the fake Hunter: role matrix,
// the stored-contact limit, cross-tenant 404s on every route, audit. Without a workspace key the
// run uses our own Hunter key and credits (ADR-0055).
import { randomBytes } from 'node:crypto';
import { QUEUE_NAMES } from '@lga/contracts';
import {
  CredentialVault,
  PLATFORM_CREDENTIALS,
  type PlatformCredentials,
  QueueRegistry,
  SharedCircuitBreaker,
  uuidv7,
} from '@lga/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let workspaceId: string;
let outsiderWorkspaceId: string;
let profileId: string;
let icpId: string;
let draftIcpId: string;
let personaId: string;

const ws = (path = '') => `/workspaces/${workspaceId}${path}`;
const idem = () => ({ 'Idempotency-Key': `disc-${randomBytes(8).toString('hex')}` });

async function icp(status: 'ACTIVE' | 'DRAFT', name: string) {
  const row = await h.prisma.icp.create({
    data: {
      workspaceId,
      businessProfileId: profileId,
      name,
      status,
      activatedAt: status === 'ACTIVE' ? new Date() : null,
      firmographics: {
        industries: ['Software'],
        employeeRanges: ['51-200'],
        revenueRanges: ['10M-50M'],
        countries: ['US', 'GB'],
        technologies: [],
        keywords: ['help desk'],
      },
      exclusions: { industries: [], countries: [], domains: ['juniper-legal.test'] },
    },
  });
  const persona = await h.prisma.targetSegment.create({
    data: {
      workspaceId,
      icpId: row.id,
      name: 'Support leaders',
      titleKeywords: ['Head of Support'],
      seniorities: ['DIRECTOR'],
      departments: ['Customer success'],
    },
  });
  return { id: row.id, personaId: persona.id };
}

async function planned(user: TestUser = owner, body: object = { icpId }) {
  const res = await user.client.post(ws('/discovery-runs'), body, idem());
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

beforeAll(async () => {
  h = await Harness.create({ INTEGRATIONS_MODE: 'fake' });
  await h.app.get(SharedCircuitBreaker).reset('hunter');
  owner = await h.verifiedUser('disc-owner');
  workspaceId = await h.createWorkspace(owner.client, 'Discovery Co');
  await h.allowSeats(workspaceId, 10);
  admin = await h.addMember(owner.client, workspaceId, 'ADMIN', 'disc-admin');
  member = await h.addMember(owner.client, workspaceId, 'MEMBER', 'disc-member');
  reader = await h.addMember(owner.client, workspaceId, 'READ_ONLY', 'disc-reader');
  outsider = await h.verifiedUser('disc-outsider');
  outsiderWorkspaceId = await h.createWorkspace(outsider.client, 'Outsider Co');

  const created = await owner.client.post(
    ws('/business-profiles'),
    {
      name: 'Helpdesk Co',
      websiteUrl: `${randomBytes(4).toString('hex')}-co.example`,
      analyze: false,
    },
    idem(),
  );
  expect(created.status).toBe(201);
  profileId = created.body.profile.id as string;
  ({ id: icpId, personaId } = await icp('ACTIVE', 'Support teams'));
  ({ id: draftIcpId } = await icp('DRAFT', 'Draft ICP'));
  await h.app.get(QueueRegistry).get(QUEUE_NAMES.discovery).drain(true);
});

afterAll(async () => {
  await h?.app.get(QueueRegistry).get(QUEUE_NAMES.discovery).drain(true);
  await h?.app.get(SharedCircuitBreaker).reset('hunter');
  await h?.close();
});

describe('without a workspace key: our own Hunter key and credits (ADR-0055)', () => {
  it('tells every member which key is used and what it costs; outsiders get 404', async () => {
    for (const user of [owner, admin, member, reader]) {
      const res = await user.client.get(ws('/integrations/data-source'));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        source: 'PLATFORM',
        provider: 'hunter',
        providerName: 'Hunter',
        status: null,
        creditsPerContact: 1,
        creditsPerCompany: 1,
      });
    }
    expect((await outsider.client.get(ws('/integrations/data-source'))).status).toBe(404);
  });

  it('asks to connect a key when this server has no key of its own', async () => {
    const platform = h.app.get<PlatformCredentials>(PLATFORM_CREDENTIALS);
    const original = platform.keyFor.bind(platform);
    const spy = vi
      .spyOn(platform, 'keyFor')
      .mockImplementation((p) => (p === 'hunter' ? null : original(p)));
    try {
      const res = await owner.client.post(ws('/discovery-runs'), { icpId }, idem());
      expect(res.status).toBe(422);
      expect(res.body.reason).toBe('NO_DATA_PROVIDER');
      expect((await owner.client.get(ws('/integrations/data-source'))).body.source).toBe('NONE');
    } finally {
      spy.mockRestore();
    }
  });

  it('estimates in credits, refuses to start with none, and starts with credits', async () => {
    const run = await planned();
    expect(run.credentialSource).toBe('PLATFORM');
    expect(run.estimate).toMatchObject({
      credentialSource: 'PLATFORM',
      discoveryCredits: run.estimate.contacts,
      providerSearchesRemaining: null,
    });
    const confirmed = { confirmed: run.estimate.requiresConfirmation };

    const grants = await h.prisma.creditGrant.findMany({ where: { workspaceId } });
    await h.prisma.creditGrant.updateMany({
      where: { workspaceId },
      data: { remainingMillicredits: 0n },
    });
    try {
      const refused = await owner.client.post(
        ws(`/discovery-runs/${run.id}/start`),
        confirmed,
        idem(),
      );
      expect(refused.status).toBe(402);
      expect(refused.body.code).toBe('CREDITS_INSUFFICIENT');
    } finally {
      for (const g of grants) {
        await h.prisma.creditGrant.update({
          where: { id: g.id },
          data: { remainingMillicredits: g.remainingMillicredits },
        });
      }
    }

    const started = await owner.client.post(
      ws(`/discovery-runs/${run.id}/start`),
      confirmed,
      idem(),
    );
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    expect(started.body).toMatchObject({ status: 'QUEUED', credentialSource: 'PLATFORM' });
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId, action: 'discovery.started', targetId: run.id },
    });
    expect(audit?.metadata).toMatchObject({ credentialSource: 'PLATFORM' });
    // Free the ICP for the tests below (one active run per ICP).
    await owner.client.post(ws(`/discovery-runs/${run.id}/cancel`), {}, idem());
    await h.app.get(QueueRegistry).get(QUEUE_NAMES.discovery).drain(true);
  });

  it('refuses to start when a key was connected after the estimate', async () => {
    const run = await planned();
    // A usable key (keyless rows never count, ADR-0056).
    const id = uuidv7();
    const sealed = h.app.get(CredentialVault).seal(workspaceId, id, 'fake_ok_late_key');
    const conn = await h.prisma.providerConnection.create({
      data: {
        id,
        workspaceId,
        provider: 'hunter',
        category: 'DATA',
        credentialsEncrypted: sealed.bytes,
        keyVersion: sealed.keyVersion,
        secretHint: sealed.hint,
      },
    });
    try {
      const res = await owner.client.post(
        ws(`/discovery-runs/${run.id}/start`),
        { confirmed: true },
        idem(),
      );
      expect(res.status).toBe(409);
      expect(res.body.reason).toBe('CREDENTIAL_SOURCE_CHANGED');
    } finally {
      await h.prisma.providerConnection.delete({ where: { id: conn.id } });
    }
  });
});

describe('planning and estimating (DISC-02)', () => {
  beforeAll(async () => {
    const res = await owner.client.post(
      ws('/integrations'),
      { provider: 'hunter', apiKey: `fake_ok_${randomBytes(12).toString('hex')}` },
      idem(),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it('builds the plan from the active ICP and estimates it with the provider (AC1, AC2)', async () => {
    const res = await owner.client.post(ws('/discovery-runs'), { icpId }, idem());
    expect(res.status).toBe(201);
    expect(res.headers.location).toBe(
      `/api/v1/workspaces/${workspaceId}/discovery-runs/${res.body.id}`,
    );
    expect(res.body).toMatchObject({
      status: 'AWAITING_CONFIRMATION',
      provider: 'hunter',
      icp: { id: icpId, name: 'Support teams' },
      personaIds: [personaId],
      plan: {
        company: {
          industries: ['Software'],
          countries: ['US', 'GB'],
          employeeRanges: ['51-200'],
          keywords: ['help desk'],
          excludeDomains: ['juniper-legal.test'],
        },
        people: { seniorities: ['DIRECTOR'], departments: ['Customer success'] },
        maxCompanies: 50,
        contactsPerCompany: 5,
      },
      estimate: {
        companiesMatching: 1284,
        companiesToSearch: 12,
        contacts: 50,
        verificationCredits: 50,
        providerSearches: 10,
        providerSearchesRemaining: 22,
        requiresConfirmation: false,
        threshold: 500,
      },
      estimateError: null,
      progress: { companiesProcessed: 0, new: 0, percent: 0 },
    });
    expect(res.body.estimate.ignored.join(' ')).toMatch(/revenue/i);
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId, action: 'discovery.planned', targetId: res.body.id },
    });
    expect(audit?.actorUserId).toBe(owner.id);
  });

  it('refuses an ICP that is not active, and personas of another ICP', async () => {
    const draft = await owner.client.post(ws('/discovery-runs'), { icpId: draftIcpId }, idem());
    expect(draft.status).toBe(409);
    expect(draft.body.reason).toBe('ICP_NOT_ACTIVE');
    const wrong = await owner.client.post(
      ws('/discovery-runs'),
      { icpId, personaIds: [randomUUIDv4()] },
      idem(),
    );
    expect(wrong.status).toBe(400);
  });

  it('re-estimates an edited plan and asks for confirmation above 500 contacts (AC3)', async () => {
    const run = await planned();
    const plan = {
      ...run.plan,
      company: { ...run.plan.company, keywords: ['bulk'] },
      maxCompanies: 100,
      contactsPerCompany: 10,
    };
    const edited = await owner.client.patch(ws(`/discovery-runs/${run.id}`), { plan });
    expect(edited.status).toBe(200);
    expect(edited.body.estimate).toMatchObject({
      companiesToSearch: 100,
      contacts: 1000,
      requiresConfirmation: true,
    });

    const unconfirmed = await owner.client.post(ws(`/discovery-runs/${run.id}/start`), {}, idem());
    expect(unconfirmed.status).toBe(428);
    expect(unconfirmed.body).toMatchObject({ reason: 'CONFIRMATION_REQUIRED', contacts: 1000 });

    const started = await owner.client.post(
      ws(`/discovery-runs/${run.id}/start`),
      { confirmed: true },
      idem(),
    );
    expect(started.status).toBe(202);
    expect(started.headers.location).toContain(`/discovery-runs/${run.id}`);
    expect(started.body.status).toBe('QUEUED');
    const row = await h.prisma.discoveryRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(row.confirmedAt).not.toBeNull();
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId, action: 'discovery.started', targetId: run.id },
    });
    expect(audit?.metadata).toMatchObject({ contacts: 1000, confirmed: true });

    // Started: the plan is fixed, and one ICP runs one discovery at a time.
    const patch = await owner.client.patch(ws(`/discovery-runs/${run.id}`), { plan });
    expect(patch.status).toBe(409);
    const again = await planned();
    const second = await owner.client.post(ws(`/discovery-runs/${again.id}/start`), {}, idem());
    expect(second.status).toBe(409);

    // DISC-03 AC5: a queued run cancels at once.
    const cancel = await owner.client.post(ws(`/discovery-runs/${run.id}/cancel`));
    expect(cancel.status).toBe(202);
    expect(cancel.body.status).toBe('CANCELED');
    expect((await owner.client.post(ws(`/discovery-runs/${run.id}/cancel`))).status).toBe(409);
  });

  it('shows an empty estimate when nothing matches', async () => {
    const run = await planned();
    const res = await owner.client.patch(ws(`/discovery-runs/${run.id}`), {
      plan: { ...run.plan, company: { ...run.plan.company, keywords: ['nothing'] } },
    });
    expect(res.body.estimate).toMatchObject({ companiesMatching: 0, contacts: 0 });
  });

  it('blocks starting at the stored-contact limit (402 with the limit)', async () => {
    const run = await planned();
    const limit = await h.prisma.entitlement.create({
      data: { workspaceId, key: 'contactsStored', value: 0n, source: 'OVERRIDE', reason: 'test' },
    });
    const res = await owner.client.post(ws(`/discovery-runs/${run.id}/start`), {}, idem());
    expect(res.status).toBe(402);
    expect(res.body.limit).toMatchObject({ key: 'contactsStored', limit: 0 });
    await h.prisma.entitlement.delete({ where: { id: limit.id } });
    await owner.client.post(ws(`/discovery-runs/${run.id}/cancel`));
  });
});

describe('progress, history and leads (DISC-03)', () => {
  it('lists started runs only, newest first, and serves one run uncached', async () => {
    const list = await owner.client.get(ws('/discovery-runs'));
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBeGreaterThan(0);
    expect(
      list.body.data.every(
        (r: { status: string }) => !['PLANNED', 'AWAITING_CONFIRMATION'].includes(r.status),
      ),
    ).toBe(true);
    const one = await owner.client.get(ws(`/discovery-runs/${list.body.data[0].id}`));
    expect(one.status).toBe(200);
    expect(one.headers['cache-control']).toBe('no-store');
  });

  it('filters leads by the run that found them ("View leads")', async () => {
    const run = await planned();
    const contact = await h.prisma.contact.create({
      data: {
        workspaceId,
        fullName: 'Found Person',
        email: 'found.person@example.test',
        emailNormalized: 'found.person@example.test',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'DISCOVERY',
      },
    });
    await h.prisma.lead.create({
      data: { workspaceId, contactId: contact.id, icpId, discoveryRunId: run.id },
    });
    const res = await owner.client.get(ws(`/leads?discoveryRunId=${run.id}`));
    expect(res.status).toBe(200);
    expect(res.body.data.map((l: { contact: { id: string } }) => l.contact.id)).toEqual([
      contact.id,
    ]);
  });
});

describe('roles (SECURITY §3.2: prospects.discover)', () => {
  it('lets Owner, Admin and Member plan; Read-only can only read', async () => {
    for (const user of [admin, member]) {
      const run = await planned(user);
      expect(run.status).toBe('AWAITING_CONFIRMATION');
      expect((await user.client.post(ws(`/discovery-runs/${run.id}/cancel`))).status).toBe(202);
    }
    const run = await planned();
    expect((await reader.client.post(ws('/discovery-runs'), { icpId }, idem())).status).toBe(403);
    expect(
      (await reader.client.patch(ws(`/discovery-runs/${run.id}`), { plan: run.plan })).status,
    ).toBe(403);
    expect(
      (await reader.client.post(ws(`/discovery-runs/${run.id}/start`), {}, idem())).status,
    ).toBe(403);
    expect((await reader.client.post(ws(`/discovery-runs/${run.id}/cancel`))).status).toBe(403);
    expect((await reader.client.get(ws(`/discovery-runs/${run.id}`))).status).toBe(200);
    expect((await reader.client.get(ws('/discovery-runs'))).status).toBe(200);
  });
});

describe('cross-tenant isolation', () => {
  it('returns 404 for another workspace’s runs and ICPs', async () => {
    const run = await planned();
    const victim = (path: string) => `/workspaces/${workspaceId}${path}`;
    const c = outsider.client;
    for (const res of [
      await c.get(victim(`/discovery-runs/${run.id}`)),
      await c.get(victim('/discovery-runs')),
      await c.post(victim('/discovery-runs'), { icpId }, idem()),
      await c.patch(victim(`/discovery-runs/${run.id}`), { plan: run.plan }),
      await c.post(victim(`/discovery-runs/${run.id}/start`), {}, idem()),
      await c.post(victim(`/discovery-runs/${run.id}/cancel`)),
    ]) {
      expect(res.status).toBe(404);
    }
    // The victim's ids under the outsider's own workspace are not found either.
    const own = (path: string) => `/workspaces/${outsiderWorkspaceId}${path}`;
    expect((await c.get(own(`/discovery-runs/${run.id}`))).status).toBe(404);
    expect((await c.post(own(`/discovery-runs/${run.id}/cancel`))).status).toBe(404);
    expect((await c.post(own('/discovery-runs'), { icpId }, idem())).status).toBe(404);
  });
});

function randomUUIDv4(): string {
  const b = randomBytes(16);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
