/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD ENR-01 to ENR-04 basic (P2.6, ADR-0050): verification, find-email, company enrichment and
// homepage-facts requests (skip reasons, the 60-day and 90-day freshness answers, the Hunter
// prerequisite, credits), facts added and removed by hand (audited), permissions per role, a
// verified email for credit spend, Idempotency-Key replays, the 30/min limit, and cross-tenant
// 404s on every route.
import { randomBytes } from 'node:crypto';
import { CompanyFactsSchema, EnrichmentRequestResultSchema, QUEUE_NAMES } from '@lga/contracts';
import {
  PLATFORM_CREDENTIALS,
  type PlatformCredentials,
  QueueRegistry,
  SharedCircuitBreaker,
} from '@lga/core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let ws: string;
const c: Record<string, string> = {};
const co: Record<string, string> = {};

const path = (p = '') => `/workspaces/${ws}${p}`;
const idem = () => ({ 'Idempotency-Key': `enr-${randomBytes(8).toString('hex')}` });
const DAY = 86_400_000;
const unknownId = '0195f000-0000-7000-8000-00000000dead';

async function drain(): Promise<void> {
  for (const q of [QUEUE_NAMES.verification, QUEUE_NAMES.enrichment])
    await h.app.get(QueueRegistry).get(q).drain(true);
}

async function connectHunter(): Promise<void> {
  const res = await owner.client.post(
    path('/integrations'),
    { provider: 'hunter', apiKey: `fake_ok_${randomBytes(12).toString('hex')}` },
    idem(),
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}

beforeAll(async () => {
  h = await Harness.create({ INTEGRATIONS_MODE: 'fake' });
  await h.app.get(SharedCircuitBreaker).reset('hunter');
  owner = await h.verifiedUser('enr-owner');
  ws = await h.createWorkspace(owner.client, 'Enrichment Co');
  await h.allowSeats(ws, 10);
  admin = await h.addMember(owner.client, ws, 'ADMIN', 'enr-admin');
  member = await h.addMember(owner.client, ws, 'MEMBER', 'enr-member');
  reader = await h.addMember(owner.client, ws, 'READ_ONLY', 'enr-reader');
  outsider = await h.verifiedUser('enr-outsider');
  await h.createWorkspace(outsider.client, 'Outsider Co');

  const p = h.prisma;
  const company = (key: string, domain: string) =>
    p.company
      .create({ data: { workspaceId: ws, name: key, domain } })
      .then((row) => (co[key] = row.id));
  await company('northwind', 'northwind-analytics.example');
  await company('quill', 'quill-content.example');
  await company('acme', `acme-${randomBytes(3).toString('hex')}.test`);
  const contact = async (
    key: string,
    data: {
      email?: string;
      first?: string;
      last?: string;
      companyId?: string;
      emailStatus?: 'VALID' | 'UNVERIFIED';
      verifiedDaysAgo?: number;
      deleted?: boolean;
    },
  ) => {
    c[key] = (
      await p.contact.create({
        data: {
          workspaceId: ws,
          companyId: data.companyId ?? co.acme!,
          firstName: data.first ?? null,
          lastName: data.last ?? null,
          fullName: [data.first, data.last].filter(Boolean).join(' ') || key,
          email: data.email ?? null,
          emailNormalized: data.email ?? null,
          emailStatus: data.emailStatus ?? 'UNVERIFIED',
          emailVerifiedAt:
            data.verifiedDaysAgo === undefined
              ? null
              : new Date(Date.now() - data.verifiedDaysAgo * DAY),
          deletedAt: data.deleted ? new Date() : null,
          lawfulBasis: 'LEGITIMATE_INTEREST',
          source: 'MANUAL',
        },
      })
    ).id;
  };
  await contact('fresh', {
    email: 'valid.fresh@acme.test',
    emailStatus: 'VALID',
    verifiedDaysAgo: 5,
  });
  await contact('stale', {
    email: 'valid.stale@acme.test',
    emailStatus: 'VALID',
    verifiedDaysAgo: 70,
  });
  await contact('new', { email: 'valid.new@acme.test' });
  await contact('noEmail', { first: 'Maya', last: 'Chen' });
  await contact('noName', { first: 'Solo' });
  await contact('gone', { email: 'valid.gone@acme.test', deleted: true });
  await drain();
});

afterAll(async () => {
  await drain();
  await h?.app.get(SharedCircuitBreaker).reset('hunter');
  await h?.close();
});

describe('POST /verifications (ENR-02)', () => {
  it('queues what needs a check, answers fresh ones for free, and says why others were skipped', async () => {
    const res = await member.client.post(
      path('/verifications'),
      { contactIds: [c.fresh, c.stale, c.new, c.noEmail, c.gone, unknownId] },
      idem(),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const body = EnrichmentRequestResultSchema.parse(res.body);
    expect(body).toMatchObject({ queued: 2, alreadyFresh: 1 });
    expect(Object.fromEntries(body.skipped.map((s) => [s.id, s.reason]))).toEqual({
      [c.noEmail!]: 'NO_EMAIL',
      [c.gone!]: 'DELETED',
      [unknownId]: 'NOT_FOUND',
    });
    const pending = await h.prisma.contact.findMany({
      where: { workspaceId: ws, verificationRequestedAt: { not: null } },
      select: { id: true },
    });
    expect(pending.map((r) => r.id).sort()).toEqual([c.stale, c.new].sort());
    expect(
      await h.prisma.auditLog.count({
        where: { workspaceId: ws, action: 'contacts.verification_requested' },
      }),
    ).toBe(1);

    // Asked again while pending: nothing new is queued.
    const again = await owner.client.post(path('/verifications'), { contactIds: [c.new] }, idem());
    expect(again.body).toMatchObject({ queued: 0, skipped: [{ id: c.new, reason: 'PENDING' }] });
  });

  it('replays the same answer for the same Idempotency-Key', async () => {
    const key = idem();
    const first = await owner.client.post(path('/verifications'), { contactIds: [c.fresh] }, key);
    const second = await owner.client.post(path('/verifications'), { contactIds: [c.fresh] }, key);
    expect(second.status).toBe(first.status);
    expect(second.body).toEqual(first.body);
    const missing = await owner.client.post(path('/verifications'), { contactIds: [c.fresh] });
    expect(missing.status).toBe(400);
  });

  it('rejects more than 500 ids and malformed ids', async () => {
    const many = Array.from({ length: 501 }, () => unknownId);
    expect(
      (await owner.client.post(path('/verifications'), { contactIds: many }, idem())).status,
    ).toBe(400);
    expect(
      (await owner.client.post(path('/verifications'), { contactIds: ['nope'] }, idem())).status,
    ).toBe(400);
  });

  it('needs a verified email to spend credits', async () => {
    const { email, password } = await h.signup('enr-unverified');
    const client = h.client();
    await client.post('/auth/login', { email, password });
    const created = await client.post('/workspaces', { name: 'Unverified Co' });
    h.trackWorkspace(created.body.id);
    // Find email and company enrichment may run on our key and spend credits too (ADR-0055).
    for (const route of [
      '/verifications',
      '/companies/research',
      '/contacts/enrich',
      '/companies/enrich',
    ]) {
      const res = await client.post(
        `/workspaces/${created.body.id}${route}`,
        route.startsWith('/contacts') || route === '/verifications'
          ? { contactIds: [unknownId] }
          : { companyIds: [unknownId] },
        idem(),
      );
      expect(res.status, route).toBe(403);
      expect(res.body.code).toBe('EMAIL_NOT_VERIFIED');
    }
  });
});

describe('find email and company enrichment (ENR-01, ENR-03)', () => {
  it('asks to connect Hunter when this server has no key of its own', async () => {
    const platform = h.app.get<PlatformCredentials>(PLATFORM_CREDENTIALS);
    const original = platform.keyFor.bind(platform);
    const spy = vi
      .spyOn(platform, 'keyFor')
      .mockImplementation((p) => (p === 'hunter' ? null : original(p)));
    try {
      const res = await owner.client.post(
        path('/contacts/enrich'),
        { contactIds: [c.noEmail] },
        idem(),
      );
      expect(res.status).toBe(422);
      expect(res.body.reason).toBe('NO_DATA_PROVIDER');
      const company = await owner.client.post(
        path('/companies/enrich'),
        { companyIds: [co.acme] },
        idem(),
      );
      expect(company.status).toBe(422);
    } finally {
      spy.mockRestore();
    }
  });

  it('without a workspace key, queues on our key, and refuses with no credits (ADR-0055)', async () => {
    const res = await owner.client.post(
      path('/contacts/enrich'),
      { contactIds: [c.noEmail] },
      idem(),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body).toMatchObject({ queued: 1 });

    const grants = await h.prisma.creditGrant.findMany({ where: { workspaceId: ws } });
    await h.prisma.creditGrant.updateMany({
      where: { workspaceId: ws },
      data: { remainingMillicredits: 0n },
    });
    try {
      const refused = await owner.client.post(path(`/companies/${co.acme}/enrich`), {}, idem());
      expect(refused.status).toBe(402);
      expect(refused.body.code).toBe('CREDITS_INSUFFICIENT');
    } finally {
      for (const g of grants) {
        await h.prisma.creditGrant.update({
          where: { id: g.id },
          data: { remainingMillicredits: g.remainingMillicredits },
        });
      }
      // Leave the records as the tests below expect them.
      await h.prisma.contact.updateMany({
        where: { workspaceId: ws },
        data: { emailSearchRequestedAt: null },
      });
      await h.app.get(QueueRegistry).get(QUEUE_NAMES.enrichment).drain(true);
    }
  });

  it('queues contacts the finder can search and skips the rest', async () => {
    await connectHunter();
    const res = await admin.client.post(
      path('/contacts/enrich'),
      { contactIds: [c.noEmail, c.noName, c.new] },
      idem(),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body).toMatchObject({ queued: 1, alreadyFresh: 0 });
    expect(
      Object.fromEntries(
        res.body.skipped.map((s: { id: string; reason: string }) => [s.id, s.reason]),
      ),
    ).toEqual({
      [c.noName!]: 'MISSING_NAME',
      [c.new!]: 'HAS_EMAIL',
    });
    const row = await h.prisma.contact.findUniqueOrThrow({ where: { id: c.noEmail! } });
    expect(row.emailSearchRequestedAt).not.toBeNull();

    const single = await member.client.post(path(`/contacts/${c.noEmail}/enrich`), {}, idem());
    expect(single.body).toMatchObject({ queued: 0, skipped: [{ reason: 'PENDING' }] });
    expect(
      (await member.client.post(path(`/contacts/${unknownId}/enrich`), {}, idem())).status,
    ).toBe(404);
  });

  it('queues company enrichment', async () => {
    const res = await member.client.post(path(`/companies/${co.acme}/enrich`), {}, idem());
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ queued: 1 });
    expect(
      (await member.client.post(path(`/companies/${unknownId}/enrich`), {}, idem())).status,
    ).toBe(404);
  });

  it('skips suppressed domains and excluded companies before the provider (Gate 2 F1, F3)', async () => {
    const p = h.prisma;
    await p.suppression.create({
      data: { workspaceId: ws, domain: 'blocked-enrich.example', reason: 'COMPETITOR' },
    });
    const blocked = await p.company.create({
      data: { workspaceId: ws, name: 'Blocked', domain: 'eu.blocked-enrich.example' },
    });
    const excluded = await p.company.create({
      data: {
        workspaceId: ws,
        name: 'Excluded',
        domain: 'excluded-enrich.example',
        status: 'EXCLUDED',
      },
    });
    const person = async (companyId: string, email?: string) =>
      (
        await p.contact.create({
          data: {
            workspaceId: ws,
            companyId,
            firstName: 'Lena',
            lastName: 'Hoffmann',
            fullName: 'Lena Hoffmann',
            email: email ?? null,
            emailNormalized: email ?? null,
            lawfulBasis: 'LEGITIMATE_INTEREST',
            source: 'MANUAL',
          },
        })
      ).id;
    const [inBlocked, inExcluded] = [await person(blocked.id), await person(excluded.id)];
    const reasons = (body: { skipped: Array<{ id: string; reason: string }> }) =>
      Object.fromEntries(body.skipped.map((s) => [s.id, s.reason]));

    const find = await owner.client.post(
      path('/contacts/enrich'),
      { contactIds: [inBlocked, inExcluded] },
      idem(),
    );
    expect(find.status, JSON.stringify(find.body)).toBe(202);
    expect(find.body.queued).toBe(0);
    expect(reasons(find.body)).toEqual({ [inBlocked]: 'SUPPRESSED', [inExcluded]: 'EXCLUDED' });

    const firmo = await owner.client.post(
      path('/companies/enrich'),
      { companyIds: [blocked.id, excluded.id] },
      idem(),
    );
    expect(firmo.status).toBe(202);
    expect(firmo.body.queued).toBe(0);
    expect(reasons(firmo.body)).toEqual({ [blocked.id]: 'SUPPRESSED', [excluded.id]: 'EXCLUDED' });

    // Verification never charges a contact of an excluded company.
    const addressed = await person(excluded.id, 'valid.excluded@excluded-enrich.example');
    const verify = await owner.client.post(
      path('/verifications'),
      { contactIds: [addressed] },
      idem(),
    );
    expect(verify.status, JSON.stringify(verify.body)).toBe(202);
    expect(verify.body).toMatchObject({
      queued: 0,
      skipped: [{ id: addressed, reason: 'EXCLUDED' }],
    });
  });
});

describe('homepage facts (ENR-04 basic)', () => {
  it('queues research and answers companies with unexpired facts from the cache', async () => {
    await h.prisma.researchFact.create({
      data: {
        workspaceId: ws,
        companyId: co.quill!,
        type: 'OTHER',
        statement: 'Quill writes long-form content for B2B software companies.',
        sourceUrl: 'https://quill-content.example/',
        retrievedAt: new Date(),
        expiresAt: new Date(Date.now() + 80 * DAY),
      },
    });
    const res = await owner.client.post(
      path('/companies/research'),
      { companyIds: [co.northwind, co.quill] },
      idem(),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body).toEqual({ queued: 1, alreadyFresh: 1, skipped: [] });

    const facts = await reader.client.get(path(`/companies/${co.northwind}/facts`));
    expect(facts.status).toBe(200);
    expect(CompanyFactsSchema.parse(facts.body)).toMatchObject({ pending: true, facts: [] });
  });

  it('skips companies on a suppressed domain before any charge (CMP-01, ADR-0051)', async () => {
    await h.prisma.suppression.create({
      data: { workspaceId: ws, domain: 'blocked-research.example', reason: 'COMPETITOR' },
    });
    const blocked = await h.prisma.company.create({
      data: {
        workspaceId: ws,
        name: 'Blocked',
        domain: 'eu.blocked-research.example',
        websiteUrl: 'https://eu.blocked-research.example/',
      },
    });
    const res = await owner.client.post(
      path('/companies/research'),
      { companyIds: [blocked.id] },
      idem(),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    expect(res.body).toEqual({
      queued: 0,
      alreadyFresh: 0,
      skipped: [{ id: blocked.id, reason: 'SUPPRESSED' }],
    });
    const row = await h.prisma.company.findUniqueOrThrow({ where: { id: blocked.id } });
    expect(row.researchRequestedAt).toBeNull();
  });

  it('adds a fact by hand with its source, and removes it (audited)', async () => {
    const bad = await member.client.post(
      path(`/companies/${co.acme}/facts`),
      { type: 'AWARD', statement: 'Won a prize.', sourceUrl: 'javascript:alert(1)' },
      idem(),
    );
    expect(bad.status).toBe(400);
    const added = await member.client.post(
      path(`/companies/${co.acme}/facts`),
      {
        type: 'AWARD',
        statement: 'Named a top workplace in 2026.',
        sourceUrl: 'https://acme.test/news/award',
      },
      idem(),
    );
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const facts = CompanyFactsSchema.parse(added.body).facts;
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ manual: true, sourceUrl: 'https://acme.test/news/award' });

    const removed = await member.client.delete(path(`/companies/${co.acme}/facts/${facts[0]!.id}`));
    expect(removed.status).toBe(200);
    expect(removed.body.facts).toEqual([]);
    expect(
      (await member.client.delete(path(`/companies/${co.acme}/facts/${facts[0]!.id}`))).status,
    ).toBe(404);
    const actions = (
      await h.prisma.auditLog.findMany({
        where: { workspaceId: ws, action: { startsWith: 'research_fact.' } },
        select: { action: true },
      })
    ).map((a) => a.action);
    expect(actions.sort()).toEqual(['research_fact.added', 'research_fact.removed']);
  });

  it('refuses research when the balance cannot pay for it (402)', async () => {
    await h.prisma.creditGrant.updateMany({
      where: { workspaceId: ws },
      data: { remainingMillicredits: 0n },
    });
    // Reservations held by earlier requests do not matter: nothing is available.
    const res = await owner.client.post(path(`/companies/${co.acme}/research`), {}, idem());
    expect(res.status).toBe(402);
    expect(res.body.code).toBe('CREDITS_INSUFFICIENT');
  });
});

describe('permissions and tenancy', () => {
  const routes = (): Array<[string, string, object]> => [
    ['post', '/verifications', { contactIds: [c.new] }],
    ['post', '/contacts/enrich', { contactIds: [c.noEmail] }],
    ['post', `/contacts/${c.noEmail}/enrich`, {}],
    ['post', '/companies/enrich', { companyIds: [co.acme] }],
    ['post', `/companies/${co.acme}/enrich`, {}],
    ['post', '/companies/research', { companyIds: [co.acme] }],
    ['post', `/companies/${co.acme}/research`, {}],
    [
      'post',
      `/companies/${co.acme}/facts`,
      { type: 'OTHER', statement: 'A fact.', sourceUrl: 'https://acme.test/' },
    ],
    ['delete', `/companies/${co.acme}/facts/${unknownId}`, {}],
  ];

  it('Read-only members cannot request or edit anything (403)', async () => {
    for (const [method, route, body] of routes()) {
      const res =
        method === 'delete'
          ? await reader.client.delete(path(route))
          : await reader.client.post(path(route), body, idem());
      expect(res.status, route).toBe(403);
    }
  });

  it('another workspace gets 404 on every route, including reads', async () => {
    for (const [method, route, body] of [
      ...routes(),
      ['get', `/companies/${co.northwind}/facts`, {}] as [string, string, object],
    ]) {
      const res =
        method === 'delete'
          ? await outsider.client.delete(path(route))
          : method === 'get'
            ? await outsider.client.get(path(route))
            : await outsider.client.post(path(route), body, idem());
      expect(res.status, route).toBe(404);
    }
  });

  it('limits requests to 30 per minute per workspace (429)', async () => {
    let status = 0;
    for (let i = 0; i < 35 && status !== 429; i++) {
      status = (await admin.client.post(path('/verifications'), { contactIds: [c.fresh] }, idem()))
        .status;
    }
    expect(status).toBe(429);
  });
});
