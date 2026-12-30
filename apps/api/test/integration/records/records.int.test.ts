/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD DISC-05, DISC-06, CMP-03 (P2.5, ADR-0049): grid search, allowlisted filters and sorts,
// manual add (lawful basis), edit with If-Match and MANUAL provenance, bulk actions per role,
// soft delete and restore, lead lists, the audited export, and cross-tenant 404s on every route.
import { randomBytes } from 'node:crypto';
import { BulkResultSchema, ContactDetailSchema, ContactItemSchema, Page } from '@lga/contracts';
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
let icpId: string;
let inactiveIcpId: string;
const c: Record<string, string> = {};
const co: Record<string, string> = {};

const path = (p = '') => `/workspaces/${ws}${p}`;
const idem = () => ({ 'Idempotency-Key': `rec-${randomBytes(8).toString('hex')}` });
const DAY = 86_400_000;
const ContactPage = Page(ContactItemSchema);

async function contactIds(user: TestUser, query: string): Promise<string[]> {
  const res = await user.client.get(path(`/contacts?limit=100&${query}`));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return ContactPage.parse(res.body).data.map((x) => x.id);
}

async function etagOf(user: TestUser, p: string): Promise<string> {
  const res = await user.client.get(path(p));
  expect(res.status).toBe(200);
  return res.headers.etag as string;
}

beforeAll(async () => {
  h = await Harness.create();
  owner = await h.verifiedUser('rec-owner');
  ws = await h.createWorkspace(owner.client, 'Records Co');
  await h.allowSeats(ws, 10);
  admin = await h.addMember(owner.client, ws, 'ADMIN', 'rec-admin');
  member = await h.addMember(owner.client, ws, 'MEMBER', 'rec-member');
  reader = await h.addMember(owner.client, ws, 'READ_ONLY', 'rec-reader');
  outsider = await h.verifiedUser('rec-outsider');
  outsiderWs = await h.createWorkspace(outsider.client, 'Outsider Co');

  const p = h.prisma;
  const profile = await p.businessProfile.create({
    data: {
      workspaceId: ws,
      name: 'Rec Profile',
      websiteUrl: 'https://rec.test',
      domain: `rec-${ws.slice(-6)}.test`,
      status: 'READY',
    },
  });
  const icp = await p.icp.create({
    data: { workspaceId: ws, businessProfileId: profile.id, name: 'Rec ICP', status: 'ACTIVE' },
  });
  icpId = icp.id;
  inactiveIcpId = (
    await p.icp.create({
      data: { workspaceId: ws, businessProfileId: profile.id, name: 'Old ICP', status: 'DRAFT' },
    })
  ).id;
  await p.targetSegment.create({
    data: { workspaceId: ws, icpId, name: 'Founders', titleKeywords: ['founder'], seniorities: [] },
  });
  const make = (data: {
    name: string;
    domain: string;
    industry?: string;
    size?: string;
    hq?: string;
  }) =>
    p.company.create({
      data: {
        workspaceId: ws,
        name: data.name,
        domain: data.domain,
        industry: data.industry ?? null,
        employeeRange: data.size ?? null,
        hqCountry: data.hq ?? null,
      },
    });
  co.zeta = (
    await make({
      name: 'Zeta Systems',
      domain: 'zeta.example',
      industry: 'Software',
      size: '11-50',
      hq: 'DE',
    })
  ).id;
  co.bank = (
    await make({
      name: 'Alpha Bank',
      domain: 'alphabank.example',
      industry: 'Banking',
      size: '1001-5000',
      hq: 'FR',
    })
  ).id;
  const contact = async (
    key: string,
    data: {
      fullName: string | null;
      email: string | null;
      companyId?: string;
      emailStatus?: 'VALID' | 'INVALID' | 'CATCH_ALL' | 'UNVERIFIED';
      country?: string;
      source?: 'DISCOVERY' | 'IMPORT' | 'MANUAL';
      seniority?: 'VP' | 'MANAGER' | 'UNKNOWN';
      title?: string;
      ageDays: number;
    },
  ) => {
    c[key] = (
      await p.contact.create({
        data: {
          workspaceId: ws,
          companyId: data.companyId ?? null,
          fullName: data.fullName,
          firstName: data.fullName?.split(' ')[0] ?? null,
          lastName: data.fullName?.split(' ').slice(1).join(' ') ?? null,
          email: data.email,
          emailNormalized: data.email,
          emailStatus: data.emailStatus ?? 'UNVERIFIED',
          country: data.country ?? null,
          seniority: data.seniority ?? 'UNKNOWN',
          title: data.title ?? null,
          lawfulBasis: 'LEGITIMATE_INTEREST',
          source: data.source ?? 'DISCOVERY',
          createdAt: new Date(Date.now() - data.ageDays * DAY),
        },
      })
    ).id;
  };
  await contact('ada', {
    fullName: 'Ada Lovelace',
    email: 'ada@zeta.example',
    companyId: co.zeta,
    emailStatus: 'VALID',
    country: 'DE',
    seniority: 'VP',
    title: 'VP Engineering',
    ageDays: 5,
  });
  await contact('alan', {
    fullName: 'Alan Turing',
    email: 'alan@zeta.example',
    companyId: co.zeta,
    emailStatus: 'INVALID',
    country: 'GB',
    source: 'IMPORT',
    ageDays: 4,
  });
  await contact('grace', {
    fullName: 'Grace Hopper',
    email: 'grace@alphabank.example',
    companyId: co.bank,
    emailStatus: 'CATCH_ALL',
    country: 'FR',
    seniority: 'MANAGER',
    title: '=HYPERLINK("http://x")',
    ageDays: 3,
  });
  await contact('pct', {
    fullName: '50% Off Deals',
    email: 'deals@alphabank.example',
    companyId: co.bank,
    ageDays: 2,
  });
  await contact('noname', {
    fullName: null,
    email: 'info@zeta.example',
    companyId: co.zeta,
    ageDays: 1,
  });
  await p.lead.create({ data: { workspaceId: ws, contactId: c.ada!, icpId, tier: 'A' } });
  await p.lead.create({ data: { workspaceId: ws, contactId: c.alan!, icpId, tier: 'C' } });
});

afterAll(async () => {
  await h?.close();
});

describe('search, filters and sorts (DISC-05 AC1/AC2)', () => {
  it('searches name, email and title, with LIKE wildcards taken literally', async () => {
    expect(await contactIds(reader, 'q=lovelace')).toEqual([c.ada]);
    expect(await contactIds(reader, 'q=alphabank')).toEqual(
      expect.arrayContaining([c.grace, c.pct]),
    );
    expect(await contactIds(reader, 'q=engineering')).toEqual([c.ada]);
    expect(await contactIds(reader, `q=${encodeURIComponent('%')}`)).toEqual([c.pct]);
    expect(await contactIds(reader, 'q=_')).toEqual([]);
  });

  it('applies every allowlisted filter', async () => {
    expect((await contactIds(reader, 'emailStatus=VALID&emailStatus=INVALID')).sort()).toEqual(
      [c.ada, c.alan].sort(),
    );
    expect(await contactIds(reader, 'country=FR')).toEqual([c.grace]);
    expect(await contactIds(reader, 'source=IMPORT')).toEqual([c.alan]);
    expect(await contactIds(reader, 'seniority=VP')).toEqual([c.ada]);
    expect((await contactIds(reader, 'industry=Banking')).sort()).toEqual([c.grace, c.pct].sort());
    expect((await contactIds(reader, 'employeeRange=11-50')).length).toBe(3);
    expect((await contactIds(reader, `icpId=${icpId}`)).sort()).toEqual([c.ada, c.alan].sort());
    expect(await contactIds(reader, `icpId=${icpId}&tier=A`)).toEqual([c.ada]);
    expect(await contactIds(reader, `companyId=${co.bank}&q=grace`)).toEqual([c.grace]);
    const today = new Date().toISOString().slice(0, 10);
    const twoDaysAgo = new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10);
    expect(
      (await contactIds(reader, `createdFrom=${twoDaysAgo}&createdTo=${today}`)).sort(),
    ).toEqual([c.pct, c.noname].sort());
  });

  it('rejects filters and sorts outside the allowlist (400)', async () => {
    for (const q of ['country=XX', 'sort=email', 'emailStatus=MAYBE', 'createdFrom=yesterday']) {
      expect((await reader.client.get(path(`/contacts?${q}`))).status, q).toBe(400);
    }
    expect((await reader.client.get(path('/companies?industry=Nope'))).status).toBe(400);
  });

  it('sorts by name (blank names last) and pages without repeats; cursors are sort-bound', async () => {
    const all = await contactIds(reader, 'sort=name');
    expect(all).toEqual([c.pct, c.ada, c.alan, c.grace, c.noname]);
    expect(await contactIds(reader, 'sort=-name')).toEqual([...all].reverse());
    expect(await contactIds(reader, 'sort=createdAt')).toEqual([
      c.ada,
      c.alan,
      c.grace,
      c.pct,
      c.noname,
    ]);
    for (const sort of ['name', '-name', '-createdAt']) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const res = await reader.client.get(
          path(
            `/contacts?limit=2&sort=${sort}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
          ),
        );
        const page = ContactPage.parse(res.body);
        seen.push(...page.data.map((x) => x.id));
        cursor = page.nextCursor;
      } while (cursor);
      expect(seen, sort).toHaveLength(5);
      expect(new Set(seen).size).toBe(5);
    }
    const first = ContactPage.parse(
      (await reader.client.get(path('/contacts?limit=2&sort=name'))).body,
    );
    const reused = await reader.client.get(
      path(`/contacts?limit=2&sort=-createdAt&cursor=${encodeURIComponent(first.nextCursor!)}`),
    );
    expect(reused.status).toBe(400);
  });

  it('filters and sorts companies', async () => {
    const ids = async (q: string) =>
      ((await reader.client.get(path(`/companies?${q}`))).body.data as Array<{ id: string }>).map(
        (x) => x.id,
      );
    expect(await ids('q=alphabank')).toEqual([co.bank]);
    expect(await ids('industry=Software')).toEqual([co.zeta]);
    expect(await ids('hqCountry=FR&hqCountry=DE&sort=name')).toEqual([co.bank, co.zeta]);
    expect(await ids('employeeRange=1001-5000')).toEqual([co.bank]);
    const zeta = (await reader.client.get(path(`/companies?q=zeta`))).body.data[0];
    expect(zeta).toMatchObject({ contactsCount: 3, status: 'ACTIVE', deletedAt: null });
  });
});

describe('manual add (DISC-06 AC1)', () => {
  const body = {
    firstName: 'Mo',
    lastName: 'Salah',
    email: 'mo@newco.example',
    title: 'Founder',
    companyName: 'NewCo',
    lawfulBasis: 'LEGITIMATE_INTEREST',
  };

  it('requires the lawful basis and a business email', async () => {
    const { lawfulBasis: _l, ...noBasis } = body;
    expect((await member.client.post(path('/contacts'), noBasis, idem())).status).toBe(400);
    const webmail = await member.client.post(
      path('/contacts'),
      { ...body, email: 'mo@gmail.com' },
      idem(),
    );
    expect(webmail.status).toBe(422);
    expect(webmail.body.reason).toBe('WEBMAIL');
    const bad = await member.client.post(
      path('/contacts'),
      { ...body, companyWebsite: 'not a site' },
      idem(),
    );
    expect(bad.status).toBe(422);
  });

  it('refuses suppressed domains', async () => {
    await h.prisma.suppression.create({
      data: { workspaceId: ws, domain: 'blocked.example', reason: 'MANUAL' },
    });
    const res = await member.client.post(
      path('/contacts'),
      { ...body, email: 'x@blocked.example' },
      idem(),
    );
    expect(res.status).toBe(422);
    expect(res.body.reason).toBe('SUPPRESSED');
  });

  it('adds a contact with MANUAL provenance, its company, an optional lead and an audit row', async () => {
    const res = await member.client.post(path('/contacts'), { ...body, icpId }, idem());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const contact = ContactDetailSchema.parse(res.body);
    c.mo = contact.id;
    expect(res.headers.etag).toBe('W/"1"');
    expect(contact).toMatchObject({
      fullName: 'Mo Salah',
      source: 'MANUAL',
      lawfulBasis: 'LEGITIMATE_INTEREST',
      emailStatus: 'UNVERIFIED',
      company: { name: 'NewCo' },
    });
    expect(contact.leads).toHaveLength(1);
    // CMP-03: every stored field shows its source, lawful basis and date.
    expect(contact.provenance.map((x) => x.field).sort()).toEqual(
      ['email', 'firstName', 'fullName', 'lastName', 'title'].sort(),
    );
    expect(new Set(contact.provenance.map((x) => x.sourceType))).toEqual(new Set(['MANUAL']));
    const source = await h.prisma.dataSource.findFirst({
      where: { workspaceId: ws, type: 'MANUAL', fieldProvenance: { some: { contactId: c.mo } } },
    });
    expect(source).toMatchObject({ provider: 'manual', actorUserId: member.id });
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId: ws, action: 'contact.created', targetId: c.mo },
    });
    expect(audit?.actorUserId).toBe(member.id);
  });

  it('answers 409 with the existing id for a duplicate, and replays an idempotent add', async () => {
    const dup = await member.client.post(
      path('/contacts'),
      { ...body, email: 'MO@newco.example' },
      idem(),
    );
    expect(dup.status).toBe(409);
    expect(dup.body.contactId).toBe(c.mo);
    const key = idem();
    const first = await member.client.post(
      path('/contacts'),
      { ...body, email: 'ra@newco.example', firstName: 'Ra' },
      key,
    );
    const again = await member.client.post(
      path('/contacts'),
      { ...body, email: 'ra@newco.example', firstName: 'Ra' },
      key,
    );
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(first.body.id);
    c.ra = first.body.id;
  });

  it('refuses an ICP that is not active and adds nothing at the contact limit (402)', async () => {
    const draft = await member.client.post(
      path('/contacts'),
      { ...body, email: 'zz@newco.example', icpId: inactiveIcpId },
      idem(),
    );
    expect(draft.status).toBe(409);
    const limit = await h.prisma.entitlement.create({
      data: {
        workspaceId: ws,
        key: 'contactsStored',
        value: 1n,
        source: 'OVERRIDE',
        reason: 'test',
      },
    });
    const res = await member.client.post(
      path('/contacts'),
      { ...body, email: 'yy@newco.example' },
      idem(),
    );
    expect(res.status).toBe(402);
    expect(res.body.limit).toMatchObject({ key: 'contactsStored', limit: 1 });
    await h.prisma.entitlement.delete({ where: { id: limit.id } });
  });

  it('lets only roles with contacts.edit add', async () => {
    expect((await reader.client.post(path('/contacts'), body, idem())).status).toBe(403);
  });

  it('adds a company (409 on a duplicate domain)', async () => {
    const res = await member.client.post(
      path('/companies'),
      {
        name: 'Omega',
        website: 'https://www.Omega.example/about',
        industry: 'Software',
        hqCountry: 'NL',
      },
      idem(),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      domain: 'omega.example',
      industry: 'Software',
      hqCountry: 'NL',
    });
    co.omega = res.body.id;
    const dup = await member.client.post(
      path('/companies'),
      { name: 'O', website: 'omega.example' },
      idem(),
    );
    expect(dup.status).toBe(409);
    expect(dup.body.companyId).toBe(co.omega);
  });
});

describe('edit (DISC-06 AC1)', () => {
  it('needs If-Match (428) and the current version (412)', async () => {
    expect((await member.client.patch(path(`/contacts/${c.ada}`), { title: 'CTO' })).status).toBe(
      428,
    );
    expect(
      (
        await member.client.patch(
          path(`/contacts/${c.ada}`),
          { title: 'CTO' },
          { 'If-Match': 'W/"9"' },
        )
      ).status,
    ).toBe(412);
  });

  it('records changed fields as MANUAL, resets the email status and audits field names only', async () => {
    const before = await h.prisma.fieldProvenance.count({ where: { contactId: c.ada } });
    const res = await member.client.patch(
      path(`/contacts/${c.ada}`),
      { title: 'CTO', email: 'ada.l@zeta.example', country: null, lastName: 'King' },
      { 'If-Match': await etagOf(member, `/contacts/${c.ada}`) },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.headers.etag).toBe('W/"2"');
    expect(res.body).toMatchObject({
      title: 'CTO',
      email: 'ada.l@zeta.example',
      emailStatus: 'UNVERIFIED',
      country: null,
      fullName: 'Ada King',
      rowVersion: 2,
    });
    const rows = await h.prisma.fieldProvenance.findMany({
      where: { contactId: c.ada },
      include: { dataSource: true },
    });
    for (const field of ['title', 'email', 'lastName', 'fullName']) {
      const matches = rows.filter((r) => r.field === field);
      expect(matches, field).toHaveLength(1);
      expect(matches[0]!.dataSource.type).toBe('MANUAL');
    }
    expect(rows.some((r) => r.field === 'country')).toBe(false);
    expect(before).toBeGreaterThanOrEqual(0);
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId: ws, action: 'contact.updated', targetId: c.ada },
    });
    expect(
      String((audit?.metadata as { fields: string }).fields)
        .split(',')
        .sort(),
    ).toEqual(['country', 'email', 'fullName', 'lastName', 'title']);
    expect(JSON.stringify(audit)).not.toContain('ada.l@');
  });

  it('refuses a taken or personal email', async () => {
    const etag = await etagOf(member, `/contacts/${c.alan}`);
    const taken = await member.client.patch(
      path(`/contacts/${c.alan}`),
      { email: 'grace@alphabank.example' },
      { 'If-Match': etag },
    );
    expect(taken.status).toBe(409);
    const webmail = await member.client.patch(
      path(`/contacts/${c.alan}`),
      { email: 'alan@yahoo.com' },
      { 'If-Match': etag },
    );
    expect(webmail.status).toBe(422);
    expect(
      (await reader.client.patch(path(`/contacts/${c.alan}`), { title: 'x' }, { 'If-Match': etag }))
        .status,
    ).toBe(403);
  });

  it('edits a company and refuses a domain another company has', async () => {
    const etag = await etagOf(member, `/companies/${co.omega}`);
    const taken = await member.client.patch(
      path(`/companies/${co.omega}`),
      { website: 'zeta.example' },
      { 'If-Match': etag },
    );
    expect(taken.status).toBe(409);
    const ok = await member.client.patch(
      path(`/companies/${co.omega}`),
      { name: 'Omega BV', employeeRange: '51-200' },
      { 'If-Match': etag },
    );
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ name: 'Omega BV', employeeRange: '51-200', rowVersion: 2 });
  });
});

describe('bulk actions (DISC-05 AC3) per role', () => {
  it('lets Members exclude and include but not delete; Read-only does nothing', async () => {
    const ex = await member.client.post(
      path('/contacts/bulk'),
      {
        action: 'exclude',
        ids: [c.alan, c.alan, '0190a0a0-0000-7000-8000-00000000dead'],
        reason: 'Asked us',
      },
      idem(),
    );
    expect(ex.status).toBe(200);
    expect(BulkResultSchema.parse(ex.body)).toMatchObject({
      updated: 1,
      skipped: [{ reason: 'NOT_FOUND' }],
    });
    expect((await h.prisma.contact.findUniqueOrThrow({ where: { id: c.alan! } })).status).toBe(
      'DO_NOT_CONTACT',
    );
    expect(await contactIds(reader, 'status=DO_NOT_CONTACT')).toEqual([c.alan]);
    const again = await member.client.post(
      path('/contacts/bulk'),
      { action: 'exclude', ids: [c.alan] },
      idem(),
    );
    expect(again.body.skipped).toEqual([{ id: c.alan, reason: 'ALREADY' }]);
    const inc = await member.client.post(
      path('/contacts/bulk'),
      { action: 'include', ids: [c.alan] },
      idem(),
    );
    expect(inc.body.updated).toBe(1);

    const del = await member.client.post(
      path('/contacts/bulk'),
      { action: 'delete', ids: [c.alan] },
      idem(),
    );
    expect(del.status).toBe(403);
    expect(
      (
        await reader.client.post(
          path('/contacts/bulk'),
          { action: 'exclude', ids: [c.alan] },
          idem(),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await member.client.post(
          path('/contacts/bulk'),
          { action: 'exclude', ids: Array(501).fill(c.alan) },
          idem(),
        )
      ).status,
    ).toBe(400); // more than 500 ids
  });

  it('soft-deletes (hidden everywhere, listed as recently deleted) and restores within 30 days', async () => {
    const del = await admin.client.post(
      path('/contacts/bulk'),
      { action: 'delete', ids: [c.grace, c.pct] },
      idem(),
    );
    expect(del.body.updated).toBe(2);
    expect(await contactIds(reader, 'q=grace')).toEqual([]);
    expect((await reader.client.get(path(`/contacts/${c.grace}`))).status).toBe(404);
    const deleted = ContactPage.parse(
      (await reader.client.get(path('/contacts?deleted=true'))).body,
    );
    expect(deleted.data.map((x) => x.id).sort()).toEqual([c.grace, c.pct].sort());
    expect(deleted.data[0]!.deletedAt).not.toBeNull();
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId: ws, action: 'contacts.bulk_delete' },
    });
    expect(audit?.metadata).toMatchObject({ count: 2 });

    // The email is free while the contact is deleted: a new contact takes it, and restore skips.
    await member.client.post(
      path('/contacts'),
      { email: 'grace@alphabank.example', firstName: 'G', lastName: 'H', lawfulBasis: 'CONSENT' },
      idem(),
    );
    await h.prisma.contact.update({
      where: { id: c.pct! },
      data: { deletedAt: new Date(Date.now() - 31 * DAY) },
    });
    const res = await owner.client.post(
      path('/contacts/bulk'),
      { action: 'restore', ids: [c.grace, c.pct, c.ada] },
      idem(),
    );
    expect(res.body).toMatchObject({ updated: 0 });
    expect(res.body.skipped).toEqual(
      expect.arrayContaining([
        { id: c.grace, reason: 'EMAIL_TAKEN' },
        { id: c.pct, reason: 'RESTORE_EXPIRED' },
        { id: c.ada, reason: 'ALREADY' },
      ]),
    );
    await h.prisma.contact.update({ where: { id: c.pct! }, data: { deletedAt: new Date() } });
    const back = await admin.client.post(
      path('/contacts/bulk'),
      { action: 'restore', ids: [c.pct] },
      idem(),
    );
    expect(back.body.updated).toBe(1);
    expect(await contactIds(reader, `q=${encodeURIComponent('50%')}`)).toEqual([c.pct]);
    expect(
      (
        await member.client.post(
          path('/contacts/bulk'),
          { action: 'restore', ids: [c.grace] },
          idem(),
        )
      ).status,
    ).toBe(403);
  });

  it('deletes a company with its contacts and restores them together', async () => {
    const del = await admin.client.post(
      path('/companies/bulk'),
      { action: 'delete', ids: [co.zeta] },
      idem(),
    );
    expect(del.status).toBe(200);
    expect(await contactIds(reader, `companyId=${co.zeta}`)).toEqual([]);
    const deletedCompanies = (await reader.client.get(path('/companies?deleted=true'))).body.data;
    expect(deletedCompanies.map((x: { id: string }) => x.id)).toEqual([co.zeta]);
    expect(deletedCompanies[0].contactsCount).toBe(3);
    const res = await admin.client.post(
      path('/companies/bulk'),
      { action: 'restore', ids: [co.zeta] },
      idem(),
    );
    expect(res.body.updated).toBe(1);
    expect((await contactIds(reader, `companyId=${co.zeta}`)).sort()).toEqual(
      [c.ada, c.alan, c.noname].sort(),
    );
    // At the contact limit only what fits comes back (owner decision 2026-12-30, ADR-0070).
    const stored = () => h.prisma.contact.count({ where: { workspaceId: ws, deletedAt: null } });
    await admin.client.post(path('/companies/bulk'), { action: 'delete', ids: [co.zeta] }, idem());
    const left = await stored();
    const limit = await h.prisma.entitlement.create({
      data: {
        workspaceId: ws,
        key: 'contactsStored',
        value: BigInt(left + 1),
        source: 'OVERRIDE',
      },
    });
    const part = await admin.client.post(
      path('/companies/bulk'),
      { action: 'restore', ids: [co.zeta] },
      idem(),
    );
    expect(part.body).toMatchObject({ updated: 1, skipped: [], contactsNotRestored: 2 });
    expect(await stored()).toBe(left + 1);
    const waiting = [c.ada!, c.alan!, c.noname!];
    const back = await contactIds(reader, `companyId=${co.zeta}`);
    const rest = waiting.filter((id) => !back.includes(id));
    const none = await admin.client.post(
      path('/contacts/bulk'),
      { action: 'restore', ids: rest },
      idem(),
    );
    expect(none.body).toMatchObject({
      updated: 0,
      skipped: rest.map((id) => ({ id, reason: 'CONTACT_LIMIT' })),
    });
    await h.prisma.entitlement.update({
      where: { id: limit.id },
      data: { value: BigInt(left + 2) },
    });
    // The first one asked for comes back.
    const one = await admin.client.post(
      path('/contacts/bulk'),
      { action: 'restore', ids: [rest[1]!, rest[0]!] },
      idem(),
    );
    expect(one.body).toMatchObject({
      updated: 1,
      skipped: [{ id: rest[0], reason: 'CONTACT_LIMIT' }],
    });
    await h.prisma.entitlement.delete({ where: { id: limit.id } });
    await admin.client.post(path('/contacts/bulk'), { action: 'restore', ids: [rest[0]!] }, idem());
    expect(await contactIds(reader, `companyId=${co.zeta}`)).toHaveLength(3);

    const ex = await member.client.post(
      path('/companies/bulk'),
      { action: 'exclude', ids: [co.bank] },
      idem(),
    );
    expect(ex.body.updated).toBe(1);
    const blocked = await member.client.post(
      path('/contacts'),
      { email: 'new@alphabank.example', firstName: 'N', lastName: 'B', lawfulBasis: 'CONSENT' },
      idem(),
    );
    expect(blocked.status).toBe(422);
    expect(blocked.body.reason).toBe('COMPANY_EXCLUDED');
    await member.client.post(
      path('/companies/bulk'),
      { action: 'include', ids: [co.bank] },
      idem(),
    );
  });
});

describe('lead lists (add to list)', () => {
  let listId: string;
  it('creates a list (unique name) and adds contacts for an ICP, creating missing leads', async () => {
    const res = await member.client.post(path('/lead-lists'), { name: 'Hot' });
    expect(res.status).toBe(201);
    listId = res.body.id;
    expect((await member.client.post(path('/lead-lists'), { name: 'Hot' })).status).toBe(409);
    const add = await member.client.post(path(`/lead-lists/${listId}/members`), {
      contactIds: [c.ada, c.noname, c.grace],
      icpId,
    });
    expect(add.status).toBe(200);
    // ada has a lead; noname gets one; grace is deleted.
    expect(add.body).toEqual({ added: 2, alreadyInList: 0, leadsCreated: 1, skipped: 1 });
    const again = await member.client.post(path(`/lead-lists/${listId}/members`), {
      contactIds: [c.ada],
      icpId,
    });
    expect(again.body).toMatchObject({ added: 0, alreadyInList: 1 });
    const draft = await member.client.post(path(`/lead-lists/${listId}/members`), {
      contactIds: [c.ada],
      icpId: inactiveIcpId,
    });
    expect(draft.status).toBe(409);
  });

  it('keeps suppressed people and excluded companies out of lists and restores (Gate 2 F4)', async () => {
    const p = h.prisma;
    const own = await member.client.post(path('/lead-lists'), { name: 'Gate 2 F4' });
    expect(own.status).toBe(201);
    const gateList: string = own.body.id;
    await p.suppression.create({
      data: { workspaceId: ws, domain: 'blocked-list.example', reason: 'COMPETITOR' },
    });
    const blockedCo = await p.company.create({
      data: { workspaceId: ws, name: 'Blocked', domain: 'blocked-list.example' },
    });
    const excludedCo = await p.company.create({
      data: { workspaceId: ws, name: 'Gone', domain: 'excluded-list.example', status: 'EXCLUDED' },
    });
    const okCo = await p.company.create({
      data: { workspaceId: ws, name: 'Fine', domain: 'fine-list.example' },
    });
    const person = async (companyId: string, email: string, deleted = false) =>
      (
        await p.contact.create({
          data: {
            workspaceId: ws,
            companyId,
            fullName: email,
            email,
            emailNormalized: email,
            lawfulBasis: 'LEGITIMATE_INTEREST',
            source: 'MANUAL',
            deletedAt: deleted ? new Date() : null,
          },
        })
      ).id;
    const blocked = await person(blockedCo.id, 'a@blocked-list.example');
    const excluded = await person(excludedCo.id, 'b@excluded-list.example');
    const fine = await person(okCo.id, 'c@fine-list.example');

    const add = await member.client.post(path(`/lead-lists/${gateList}/members`), {
      contactIds: [blocked, excluded, fine],
      icpId,
    });
    expect(add.status, JSON.stringify(add.body)).toBe(200);
    expect(add.body).toEqual({ added: 1, alreadyInList: 0, leadsCreated: 1, skipped: 2 });
    expect(
      await p.lead.count({ where: { workspaceId: ws, contactId: { in: [blocked, excluded] } } }),
    ).toBe(0);

    // Adding existing leads directly is filtered the same way.
    const lead = await p.lead.create({ data: { workspaceId: ws, contactId: blocked, icpId } });
    const byLead = await member.client.post(path(`/lead-lists/${gateList}/members`), {
      leadIds: [lead.id],
    });
    expect(byLead.body).toMatchObject({ added: 0, skipped: 1 });

    // A contact suppressed while deleted stays deleted.
    const later = await person(okCo.id, 'later@fine-list.example', true);
    const sup = await owner.client.post(path('/suppressions'), {
      email: 'later@fine-list.example',
      reason: 'EXISTING_CUSTOMER',
    });
    expect(sup.status, JSON.stringify(sup.body)).toBe(201);
    const restore = await owner.client.post(
      path('/contacts/bulk'),
      { action: 'restore', ids: [later] },
      idem(),
    );
    expect(restore.body).toMatchObject({
      updated: 0,
      skipped: [{ id: later, reason: 'SUPPRESSED' }],
    });
    expect((await p.contact.findUniqueOrThrow({ where: { id: later } })).deletedAt).not.toBeNull();
  });

  it('lists, renames, removes members and deletes; deleted contacts are not counted', async () => {
    const detail = (await reader.client.get(path(`/lead-lists/${listId}`))).body;
    expect(detail.membersCount).toBe(2);
    await admin.client.post(path('/contacts/bulk'), { action: 'delete', ids: [c.noname] }, idem());
    expect((await reader.client.get(path(`/lead-lists/${listId}`))).body.membersCount).toBe(1);
    await admin.client.post(path('/contacts/bulk'), { action: 'restore', ids: [c.noname] }, idem());
    const renamed = await member.client.patch(path(`/lead-lists/${listId}`), { name: 'Warm' });
    expect(renamed.body).toMatchObject({ name: 'Warm', membersCount: 2 });
    const leadId = detail.leads[0].id;
    const removed = await member.client.post(path(`/lead-lists/${listId}/members/remove`), {
      leadIds: [leadId],
    });
    expect(removed.body).toEqual({ removed: 1 });
    const byLead = await member.client.post(path(`/lead-lists/${listId}/members`), {
      leadIds: [leadId],
    });
    expect(byLead.body).toMatchObject({ added: 1 });
    expect((await reader.client.post(path('/lead-lists'), { name: 'Nope' })).status).toBe(403);
    expect((await member.client.delete(path(`/lead-lists/${listId}`))).status).toBe(204);
    expect((await reader.client.get(path(`/lead-lists/${listId}`))).status).toBe(404);
  });
});

describe('export (Owner/Admin, re-auth, audited, formula-safe)', () => {
  it('is Owner/Admin only and needs a recent re-auth', async () => {
    expect((await member.client.post(path('/contacts/export'), {})).status).toBe(403);
    await h.prisma.session.updateMany({
      where: { userId: admin.id },
      data: { reauthenticatedAt: null },
    });
    await h.flushSessionCache();
    const stale = await admin.client.post(path('/contacts/export'), {});
    expect(stale.status).toBe(403);
    expect(stale.body.code).toBe('REAUTH_REQUIRED');
    await admin.client.post('/auth/reauthenticate', { password: admin.password });
    expect((await admin.client.post(path('/contacts/export'), {})).status).toBe(200);
  });

  it('streams the filtered contacts as CSV with formula cells escaped, and audits it', async () => {
    // The contact that took Grace's address: French, with a formula as its title.
    await h.prisma.contact.updateMany({
      where: { workspaceId: ws, emailNormalized: 'grace@alphabank.example', deletedAt: null },
      data: { country: 'FR', title: '=HYPERLINK("http://x")' },
    });
    const res = await owner.client.post(path('/contacts/export'), { country: ['FR'] });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toMatch(
      /^attachment; filename="contacts-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    expect(res.headers['cache-control']).toBe('no-store');
    const text = res.text;
    expect(text.startsWith('﻿')).toBe(true);
    const lines = text.slice(1).split('\r\n').filter(Boolean);
    expect(lines[0]).toMatch(/^First name,Last name,Full name,Email/);
    expect(lines).toHaveLength(1 + Number(res.headers['x-export-count']));
    expect(text).toContain(`"'=HYPERLINK(""http://x"")"`);
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId: ws, action: 'contacts.exported', actorUserId: owner.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit?.metadata).toMatchObject({ filters: 'country', sort: '-createdAt' });
  });

  it('allows 10 exports per hour', async () => {
    let status = 200;
    for (let i = 0; i < 12 && status === 200; i++) {
      status = (await owner.client.post(path('/contacts/export'), { q: 'zz-none' })).status;
    }
    expect(status).toBe(429);
  });
});

describe('cross-tenant isolation (404 on every new route)', () => {
  it('hides workspace A records and lists from workspace B users', async () => {
    const etag = 'W/"1"';
    const routes: Array<[string, string, unknown?, Record<string, string>?]> = [
      [
        'post',
        '/contacts',
        { email: 'x@y.example', firstName: 'X', lastName: 'Y', lawfulBasis: 'CONSENT' },
        idem(),
      ],
      ['patch', `/contacts/${c.ada}`, { title: 'x' }, { 'If-Match': etag }],
      ['post', '/contacts/bulk', { action: 'exclude', ids: [c.ada] }, idem()],
      ['post', '/contacts/export', {}],
      ['post', '/companies', { name: 'X', website: 'x.example' }, idem()],
      ['patch', `/companies/${co.zeta}`, { name: 'x' }, { 'If-Match': etag }],
      ['post', '/companies/bulk', { action: 'exclude', ids: [co.zeta] }, idem()],
      ['post', '/lead-lists', { name: 'X' }],
    ];
    for (const [method, p, body, headers] of routes) {
      const res = await outsider.client.request(method as 'post', path(p), body, headers);
      expect(res.status, `${method} ${p}`).toBe(404);
    }
    // In their own workspace, A's ids simply do not exist.
    const own = (p: string) => `/workspaces/${outsiderWs}${p}`;
    expect(
      (await outsider.client.patch(own(`/contacts/${c.ada}`), { title: 'x' }, { 'If-Match': etag }))
        .status,
    ).toBe(404);
    expect(
      (
        await outsider.client.patch(
          own(`/companies/${co.zeta}`),
          { name: 'x' },
          { 'If-Match': etag },
        )
      ).status,
    ).toBe(404);
    const bulk = await outsider.client.post(
      own('/contacts/bulk'),
      { action: 'exclude', ids: [c.ada] },
      idem(),
    );
    expect(bulk.body).toMatchObject({ updated: 0, skipped: [{ id: c.ada, reason: 'NOT_FOUND' }] });
    const list = await outsider.client.post(own('/lead-lists'), { name: 'Mine' });
    const add = await outsider.client.post(own(`/lead-lists/${list.body.id}/members`), {
      contactIds: [c.ada],
      icpId,
    });
    expect(add.status).toBe(404); // A's ICP is not found in B
    const aList = (await owner.client.post(path('/lead-lists'), { name: 'A only' })).body.id;
    for (const [method, p, body] of [
      ['patch', `/lead-lists/${aList}`, { name: 'x' }],
      ['delete', `/lead-lists/${aList}`, undefined],
      ['post', `/lead-lists/${aList}/members`, { leadIds: [c.ada] }],
      ['post', `/lead-lists/${aList}/members/remove`, { leadIds: [c.ada] }],
    ] as const) {
      expect((await outsider.client.request(method, own(p), body)).status, p).toBe(404);
    }
    expect((await h.prisma.contact.findUniqueOrThrow({ where: { id: c.ada! } })).title).toBe('CTO');
  });
});
