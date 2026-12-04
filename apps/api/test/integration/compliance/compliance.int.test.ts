/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD CMP-01 and CMP-02 (P2.7, ADR-0051): the suppression list (search, add, CSV upload, remove
// with protected reasons), admission refusals after a suppression is added through the API, the
// recipient country policy (attestations, overrides, versioned texts), audit rows, roles
// (Owner/Admin only) and cross-tenant 404s on every route.
import { randomBytes } from 'node:crypto';
import { ATTESTATION_TEXTS, CountryPolicyViewSchema, SuppressionListSchema } from '@lga/contracts';
import { suppressionEmailHash } from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SESSION_COOKIE } from '../../../src/auth/cookies.js';
import { API_PREFIX } from '../../../src/configure-app.js';
import { httpClient } from '../../test-app.js';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let ws: string;
let otherWs: string;
let contactId: string;

const path = (p = '', workspace = ws) => `/workspaces/${workspace}${p}`;
const idem = () => ({ 'Idempotency-Key': `cmp-${randomBytes(8).toString('hex')}` });
const OVERRIDE = { accepted: true, textVersion: ATTESTATION_TEXTS.COUNTRY_OVERRIDE.version };

function upload(user: TestUser, workspace: string, content: string, reason?: string) {
  let req = httpClient(h.app)
    .post(
      `/${API_PREFIX}/workspaces/${workspace}/suppressions/import${reason ? `?reason=${reason}` : ''}`,
    )
    .set('Origin', h.env.APP_ORIGIN)
    .set('X-Requested-With', 'lga-web')
    .set('X-Forwarded-For', user.client.ip)
    .set('User-Agent', user.client.userAgent);
  if (user.client.cookie) req = req.set('Cookie', `${SESSION_COOKIE}=${user.client.cookie}`);
  return req.attach('file', Buffer.from(content, 'utf8'), 'suppressions.csv');
}

async function list(query = '') {
  const res = await owner.client.get(path(`/suppressions?limit=100&${query}`));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return SuppressionListSchema.parse(res.body);
}

const audits = (action: string) =>
  h.prisma.auditLog.findMany({ where: { workspaceId: ws, action }, orderBy: { createdAt: 'asc' } });

beforeAll(async () => {
  h = await Harness.create();
  owner = await h.verifiedUser('cmp-owner');
  ws = await h.createWorkspace(owner.client, 'Compliance Co');
  await h.allowSeats(ws, 10);
  admin = await h.addMember(owner.client, ws, 'ADMIN', 'cmp-admin');
  member = await h.addMember(owner.client, ws, 'MEMBER', 'cmp-member');
  reader = await h.addMember(owner.client, ws, 'READ_ONLY', 'cmp-reader');
  outsider = await h.verifiedUser('cmp-outsider');
  otherWs = await h.createWorkspace(outsider.client, 'Other Co');
});

afterAll(async () => {
  await h?.close();
});

describe('suppression list (CMP-01 AC1)', () => {
  it('adds an address (hashed + normalized) and a domain, with audit rows without the value', async () => {
    const email = await admin.client.post(path('/suppressions'), {
      email: '  Pat.Doe@Example.COM ',
      reason: 'EXISTING_CUSTOMER',
      note: 'Signed in March',
    });
    expect(email.status, JSON.stringify(email.body)).toBe(201);
    expect(email.body).toMatchObject({
      alreadySuppressed: false,
      suppression: {
        kind: 'EMAIL',
        email: 'pat.doe@example.com',
        domain: null,
        reason: 'EXISTING_CUSTOMER',
        protected: false,
        note: 'Signed in March',
        sourceType: 'manual',
      },
    });
    const row = await h.prisma.suppression.findUniqueOrThrow({
      where: { id: email.body.suppression.id },
    });
    expect(Buffer.from(row.emailHash!)).toEqual(
      Buffer.from(suppressionEmailHash('pat.doe@example.com', h.env.EMAIL_HASH_PEPPER)),
    );
    expect(row.createdByUserId).toBe(admin.id);

    const domain = await owner.client.post(path('/suppressions'), {
      domain: 'https://www.Rival.example/',
      reason: 'COMPETITOR',
    });
    expect(domain.status, JSON.stringify(domain.body)).toBe(201);
    expect(domain.body.suppression).toMatchObject({ kind: 'DOMAIN', domain: 'rival.example' });

    const added = await audits('suppression.added');
    expect(added.map((a) => a.metadata)).toEqual([
      { kind: 'EMAIL', reason: 'EXISTING_CUSTOMER' },
      { kind: 'DOMAIN', reason: 'COMPETITOR' },
    ]);
    expect(JSON.stringify(added)).not.toContain('pat.doe');
  });

  it('re-adding an entry returns it unchanged (200, alreadySuppressed)', async () => {
    const res = await owner.client.post(path('/suppressions'), {
      email: 'pat.doe@example.com',
      reason: 'MANUAL',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      alreadySuppressed: true,
      suppression: { reason: 'EXISTING_CUSTOMER' },
    });
    expect(await audits('suppression.added')).toHaveLength(2);
  });

  it('validates input: exactly one of email or domain, manual reasons only', async () => {
    for (const body of [
      { reason: 'MANUAL' },
      { email: 'a@b.example', domain: 'b.example', reason: 'MANUAL' },
      { email: 'not-an-email', reason: 'MANUAL' },
      { domain: 'nodot', reason: 'MANUAL' },
      { email: 'a@b.example', reason: 'UNSUBSCRIBED' },
    ]) {
      const res = await owner.client.post(path('/suppressions'), body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('lists newest first, searches by text and by exact address (hash-only rows too)', async () => {
    // An erased entry: only the hash is kept (CMP-04 later).
    await h.prisma.suppression.create({
      data: {
        workspaceId: ws,
        emailHash: suppressionEmailHash('gone@erased.example', h.env.EMAIL_HASH_PEPPER),
        reason: 'ERASURE_REQUEST',
        sourceType: 'dsar',
      },
    });
    const all = await list();
    expect(all.data[0]).toMatchObject({ hashedOnly: true, protected: true, email: null });
    expect(all.data.map((d) => d.email ?? d.domain)).toEqual([
      null,
      'rival.example',
      'pat.doe@example.com',
    ]);
    expect((await list('q=rival')).data.map((d) => d.domain)).toEqual(['rival.example']);
    expect((await list('q=gone@erased.example')).data).toHaveLength(1);
    expect((await list('q=%25')).data).toHaveLength(0);
    expect((await list('kind=DOMAIN')).data).toHaveLength(1);
    expect((await list('reason=EXISTING_CUSTOMER')).data).toHaveLength(1);

    const first = await owner.client.get(path('/suppressions?limit=2'));
    expect(first.body.data).toHaveLength(2);
    const next = await owner.client.get(
      path(`/suppressions?limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`),
    );
    expect(next.body.data.map((d: { email: string }) => d.email)).toEqual(['pat.doe@example.com']);
  });

  it('removes entries but never opt-outs, complaints or data requests (409)', async () => {
    const protectedRow = await h.prisma.suppression.create({
      data: { workspaceId: ws, domain: 'optout.example', reason: 'UNSUBSCRIBED' },
    });
    const refused = await owner.client.delete(path(`/suppressions/${protectedRow.id}`));
    expect(refused.status).toBe(409);
    expect(refused.body.reason).toBe('SUPPRESSION_PROTECTED');

    const { data } = await list('q=rival');
    const removed = await admin.client.delete(path(`/suppressions/${data[0]!.id}`));
    expect(removed.status).toBe(204);
    expect((await list('q=rival')).data).toHaveLength(0);
    expect((await audits('suppression.removed')).map((a) => a.metadata)).toEqual([
      { kind: 'DOMAIN', reason: 'COMPETITOR' },
    ]);
    expect((await owner.client.delete(path(`/suppressions/${data[0]!.id}`))).status).toBe(404);
  });

  it('uploads a CSV: named columns or one column, counts, row errors and an audit row', async () => {
    const res = await upload(
      owner,
      ws,
      'Email,Domain\r\nann@acme.example,\r\nPAT.DOE@example.com,\r\n,blocked.example\r\nnot an address,\r\nbo@acme.example,acme.example\r\n',
      'COMPETITOR',
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      added: 4,
      alreadySuppressed: 1,
      invalid: 1,
      errors: [{ row: 4, code: 'INVALID_VALUE' }],
    });
    expect((await list('q=blocked.example')).data[0]).toMatchObject({
      reason: 'COMPETITOR',
      sourceType: 'csv',
    });

    const single = await upload(owner, ws, 'carl@single.example\nsingle-two.example\n');
    expect(single.body).toMatchObject({ added: 2, invalid: 0 });
    expect((await list('q=single-two')).data[0]).toMatchObject({ reason: 'MANUAL' });

    const [imported] = (await audits('suppressions.imported')).slice(0, 1);
    expect(imported?.metadata).toEqual({
      reason: 'COMPETITOR',
      added: 4,
      alreadySuppressed: 1,
      invalid: 1,
    });
  });

  it('rejects files over 1 MB (413), over 10,000 rows, empty files and bad reasons', async () => {
    const big = await upload(owner, ws, `${'a'.repeat(1_000_001)}\n`);
    expect(big.status).toBe(413);
    expect(big.body.reason).toBe('TOO_LARGE');
    const rows = Array.from({ length: 10_001 }, (_, i) => `p${i}@many.example`).join('\n');
    const many = await upload(owner, ws, rows);
    expect(many.status).toBe(400);
    expect(many.body.errors[0].code).toBe('too_many_rows');
    expect((await upload(owner, ws, '')).status).toBe(400);
    expect((await upload(owner, ws, 'a@b.example', 'UNSUBSCRIBED')).status).toBe(400);
  });

  it('suppressions added here are enforced at manual add (address, domain and subdomain)', async () => {
    const contact = {
      firstName: 'Ann',
      lastName: 'Lee',
      title: 'Founder',
      companyName: 'Acme',
      lawfulBasis: 'LEGITIMATE_INTEREST',
    };
    for (const email of ['ann@acme.example', 'x@blocked.example', 'y@eu.blocked.example']) {
      const res = await member.client.post(path('/contacts'), { ...contact, email }, idem());
      expect(res.status, email).toBe(422);
      expect(res.body.reason).toBe('SUPPRESSED');
    }
    const fine = await member.client.post(
      path('/contacts'),
      { ...contact, email: 'ann@fine.example' },
      idem(),
    );
    expect(fine.status, JSON.stringify(fine.body)).toBe(201);
    contactId = fine.body.id;
  });
});

describe('country policy (CMP-02)', () => {
  it('shows the launch defaults, DE/AT blocked without consent, and an UNKNOWN row', async () => {
    const res = await admin.client.get(path('/compliance/country-policy'));
    expect(res.status).toBe(200);
    const view = CountryPolicyViewSchema.parse(res.body);
    const by = new Map(view.countries.map((c) => [c.code, c]));
    expect(by.get('US')).toMatchObject({
      effectivePolicy: 'ALLOW',
      status: 'ALLOWED',
      launchMarket: true,
    });
    expect(by.get('GB')?.note).toContain('Sole traders');
    expect(by.get('CA')).toMatchObject({
      status: 'NEEDS_ATTESTATION',
      reason: 'IMPLIED_CONSENT_MISSING',
    });
    expect(by.get('DE')).toMatchObject({
      effectivePolicy: 'BLOCK_WITHOUT_CONSENT',
      status: 'BLOCKED',
    });
    expect(by.get('AT')?.status).toBe('BLOCKED');
    expect(by.get('FR')).toMatchObject({
      effectivePolicy: 'ALLOW_WITH_WARNING',
      status: 'NEEDS_ATTESTATION',
    });
    expect(by.get('UNKNOWN')).toMatchObject({ status: 'NEEDS_ATTESTATION' });
    expect(view.attestations).toEqual({ IMPLIED_CONSENT_CA_AU: null, WARNING_COUNTRIES: null });
  });

  it('accepts the workspace attestations with the current text (audited), and revokes them', async () => {
    const stale = await admin.client.post(
      path('/compliance/country-policy/attestations/WARNING_COUNTRIES'),
      { accepted: true, textVersion: '2000-01-01.1' },
    );
    expect(stale.status).toBe(422);
    expect(stale.body.reason).toBe('ATTESTATION_TEXT_OUTDATED');
    const unaccepted = await admin.client.post(
      path('/compliance/country-policy/attestations/WARNING_COUNTRIES'),
      { accepted: false, textVersion: ATTESTATION_TEXTS.WARNING_COUNTRIES.version },
    );
    expect(unaccepted.status).toBe(400);

    const before = await h.prisma.workspace.findUniqueOrThrow({ where: { id: ws } });
    const res = await admin.client.post(
      path('/compliance/country-policy/attestations/WARNING_COUNTRIES'),
      { accepted: true, textVersion: ATTESTATION_TEXTS.WARNING_COUNTRIES.version },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const view = CountryPolicyViewSchema.parse(res.body);
    expect(view.attestations.WARNING_COUNTRIES).toMatchObject({ current: true });
    expect(view.attestations.WARNING_COUNTRIES?.byName).toBeTruthy();
    expect(view.countries.find((c) => c.code === 'FR')).toMatchObject({
      status: 'ALLOWED',
      reason: 'WARNING_ATTESTED',
    });
    const after = await h.prisma.workspace.findUniqueOrThrow({ where: { id: ws } });
    expect(after.rowVersion).toBe(before.rowVersion + 1);
    expect(after.settings).toMatchObject({
      complianceAttestations: { WARNING_COUNTRIES: { attestedByUserId: admin.id } },
    });
    expect((await audits('compliance.attestation_accepted')).map((a) => a.actorUserId)).toEqual([
      admin.id,
    ]);

    await owner.client.post(path('/compliance/country-policy/attestations/IMPLIED_CONSENT_CA_AU'), {
      accepted: true,
      textVersion: ATTESTATION_TEXTS.IMPLIED_CONSENT_CA_AU.version,
    });
    const revoked = await owner.client.delete(
      path('/compliance/country-policy/attestations/IMPLIED_CONSENT_CA_AU'),
    );
    expect(revoked.status).toBe(200);
    expect(revoked.body.attestations.IMPLIED_CONSENT_CA_AU).toBeNull();
    expect(await audits('compliance.attestation_revoked')).toHaveLength(1);
    // Revoking again changes nothing and writes no audit row.
    await owner.client.delete(
      path('/compliance/country-policy/attestations/IMPLIED_CONSENT_CA_AU'),
    );
    expect(await audits('compliance.attestation_revoked')).toHaveLength(1);
  });

  it('overrides one country with its own attestation, and resets it', async () => {
    const missing = await admin.client.put(path('/compliance/country-policy/overrides/DE'), {
      policy: 'ALLOW',
    });
    expect(missing.status).toBe(400);
    const bad = await admin.client.put(path('/compliance/country-policy/overrides/XX'), {
      policy: 'ALLOW',
      attestation: OVERRIDE,
    });
    expect(bad.status).toBe(400);

    const res = await admin.client.put(path('/compliance/country-policy/overrides/DE'), {
      policy: 'ALLOW',
      attestation: OVERRIDE,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.countries.find((c: { code: string }) => c.code === 'DE')).toMatchObject({
      defaultPolicy: 'BLOCK_WITHOUT_CONSENT',
      effectivePolicy: 'ALLOW',
      status: 'ALLOWED',
      reason: 'OVERRIDE_ATTESTED',
      override: { policy: 'ALLOW', current: true },
    });
    // Stricter than the default is allowed too.
    const us = await owner.client.put(path('/compliance/country-policy/overrides/US'), {
      policy: 'BLOCK_WITHOUT_CONSENT',
      attestation: OVERRIDE,
    });
    expect(us.body.countries.find((c: { code: string }) => c.code === 'US').status).toBe('BLOCKED');

    expect((await audits('country_policy.override_set')).map((a) => a.metadata)).toEqual([
      expect.objectContaining({ country: 'DE', from: 'BLOCK_WITHOUT_CONSENT', to: 'ALLOW' }),
      expect.objectContaining({ country: 'US', from: 'ALLOW', to: 'BLOCK_WITHOUT_CONSENT' }),
    ]);

    const reset = await admin.client.delete(path('/compliance/country-policy/overrides/DE'));
    expect(reset.status).toBe(200);
    expect(reset.body.countries.find((c: { code: string }) => c.code === 'DE')).toMatchObject({
      override: null,
      status: 'BLOCKED',
    });
    expect(await audits('country_policy.override_cleared')).toHaveLength(1);
    // Choosing the default again is a reset, not a new override.
    await owner.client.put(path('/compliance/country-policy/overrides/US'), {
      policy: 'ALLOW',
      attestation: OVERRIDE,
    });
    const settings = (await h.prisma.workspace.findUniqueOrThrow({ where: { id: ws } }))
      .settings as { countryPolicyOverrides?: Record<string, unknown> };
    expect(settings.countryPolicyOverrides).toEqual({});
  });

  it('a settings PATCH keeps the compliance settings', async () => {
    await owner.client.put(path('/compliance/country-policy/overrides/FR'), {
      policy: 'BLOCK_WITHOUT_CONSENT',
      attestation: OVERRIDE,
    });
    const current = await owner.client.get(path());
    const patched = await owner.client.patch(
      path(),
      { autoVerify: false },
      { 'If-Match': current.headers.etag as string },
    );
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    const view = await owner.client.get(path('/compliance/country-policy'));
    expect(view.body.countries.find((c: { code: string }) => c.code === 'FR').override.policy).toBe(
      'BLOCK_WITHOUT_CONSENT',
    );
    expect(view.body.attestations.WARNING_COUNTRIES).not.toBeNull();
  });
});

describe('contact read models (CMP-01, CMP-02)', () => {
  it('show the country policy status, its note, and whether the contact is suppressed', async () => {
    await h.prisma.contact.update({ where: { id: contactId }, data: { country: 'DE' } });
    const detail = await reader.client.get(path(`/contacts/${contactId}`));
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      suppressed: false,
      countryPolicy: {
        policy: 'BLOCK_WITHOUT_CONSENT',
        status: 'BLOCKED',
        reason: 'CONSENT_REQUIRED',
        unknownCountry: false,
      },
    });
    expect(detail.body.countryPolicy.note).toContain('consent');
    const grid = await reader.client.get(path('/contacts?country=DE'));
    expect(grid.body.data.find((x: { id: string }) => x.id === contactId).countryPolicy).toEqual({
      policy: 'BLOCK_WITHOUT_CONSENT',
      status: 'BLOCKED',
      reason: 'CONSENT_REQUIRED',
    });

    await owner.client.post(path('/suppressions'), { domain: 'fine.example', reason: 'MANUAL' });
    const after = await reader.client.get(path(`/contacts/${contactId}`));
    expect(after.body.suppressed).toBe(true);
  });
});

describe('permissions and tenancy', () => {
  const routes = (id = '0195f000-0000-7000-8000-0000000000ff') =>
    [
      ['get', '/suppressions', undefined],
      ['post', '/suppressions', { email: 'p@perm.example', reason: 'MANUAL' }],
      ['delete', `/suppressions/${id}`, undefined],
      ['get', '/compliance/country-policy', undefined],
      [
        'put',
        '/compliance/country-policy/overrides/FR',
        { policy: 'ALLOW', attestation: OVERRIDE },
      ],
      ['delete', '/compliance/country-policy/overrides/FR', undefined],
      [
        'post',
        '/compliance/country-policy/attestations/WARNING_COUNTRIES',
        { accepted: true, textVersion: ATTESTATION_TEXTS.WARNING_COUNTRIES.version },
      ],
      ['delete', '/compliance/country-policy/attestations/WARNING_COUNTRIES', undefined],
    ] as const;

  it('Members and Read-only users get 403 on every route', async () => {
    for (const user of [member, reader]) {
      for (const [method, p, body] of routes()) {
        const res = await user.client.request(method, path(p), body);
        expect(res.status, `${method} ${p}`).toBe(403);
      }
      expect((await upload(user, ws, 'a@b.example')).status).toBe(403);
    }
  });

  it("another workspace's members get 404, and ids from this workspace are not found there", async () => {
    const entry = (await list()).data[0]!;
    for (const [method, p, body] of routes(entry.id)) {
      const res = await outsider.client.request(method, path(p), body);
      expect(res.status, `${method} ${p}`).toBe(404);
    }
    expect((await upload(outsider, ws, 'a@b.example')).status).toBe(404);
    const elsewhere = await outsider.client.delete(path(`/suppressions/${entry.id}`, otherWs));
    expect(elsewhere.status).toBe(404);
    const theirs = await outsider.client.get(path('/suppressions', otherWs));
    expect(theirs.body.data).toEqual([]);
    expect(await h.prisma.suppression.count({ where: { id: entry.id } })).toBe(1);
  });
});
