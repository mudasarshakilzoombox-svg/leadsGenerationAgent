/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD DISC-04 (P2.4, ADR-0030, ADR-0048): streamed CSV upload with the TM-08 checks (size, rows,
// binary, malformed, encodings), mapping, attestation required, start, discard, the error-report
// download, the contact limit, roles, idempotency and cross-tenant 404s on every route.
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { QUEUE_NAMES } from '@lga/contracts';
import { fileKey, QueueRegistry } from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SESSION_COOKIE } from '../../../src/auth/cookies.js';
import { API_PREFIX } from '../../../src/configure-app.js';
import { httpClient } from '../../test-app.js';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let storage: string;
let owner: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let workspaceId: string;
let outsiderWorkspaceId: string;

const ws = (p = '') => `/workspaces/${workspaceId}${p}`;
const idem = () => ({ 'Idempotency-Key': `imp-${randomBytes(8).toString('hex')}` });
const CSV =
  'Email,First Name,Last Name,Job Title,Company,Website\r\nann@acme.io,Ann,Lee,CEO,Acme,acme.io\r\nbo@acme.io,Bo,Ng,CTO,Acme,acme.io\r\n';

/** A multipart upload as the signed-in user (the harness client only sends JSON). */
function upload(
  user: TestUser,
  workspace: string,
  content: string | Buffer,
  fileName = 'leads.csv',
  key = idem()['Idempotency-Key'],
) {
  let req = httpClient(h.app)
    .post(`/${API_PREFIX}/workspaces/${workspace}/imports`)
    .set('Origin', h.env.APP_ORIGIN)
    .set('X-Requested-With', 'lga-web')
    .set('X-Forwarded-For', user.client.ip)
    .set('User-Agent', user.client.userAgent)
    .set('Idempotency-Key', key);
  if (user.client.cookie) req = req.set('Cookie', `${SESSION_COOKIE}=${user.client.cookie}`);
  return req.attach(
    'file',
    Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'),
    fileName,
  );
}

async function uploaded(user: TestUser = owner, content: string | Buffer = CSV) {
  const res = await upload(user, workspaceId, content);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.import;
}

const attestation = {
  lawfulBasis: 'CUSTOMER_PROVIDED',
  sourceDescription: 'Badge scans from our own trade show stand',
};

beforeAll(async () => {
  storage = await mkdtemp(path.join(tmpdir(), 'lga-api-imports-'));
  h = await Harness.create({ FILE_STORAGE_DIR: storage });
  owner = await h.verifiedUser('imp-owner');
  workspaceId = await h.createWorkspace(owner.client, 'Import Co');
  await h.allowSeats(workspaceId, 10);
  member = await h.addMember(owner.client, workspaceId, 'MEMBER', 'imp-member');
  reader = await h.addMember(owner.client, workspaceId, 'READ_ONLY', 'imp-reader');
  outsider = await h.verifiedUser('imp-outsider');
  outsiderWorkspaceId = await h.createWorkspace(outsider.client, 'Outsider Co');
  await h.app.get(QueueRegistry).get(QUEUE_NAMES.discovery).drain(true);
});

afterAll(async () => {
  await h?.app.get(QueueRegistry).get(QUEUE_NAMES.discovery).drain(true);
  await h?.close();
  await rm(storage, { recursive: true, force: true });
});

describe('upload (DISC-04 AC1, TM-08)', () => {
  it('streams the CSV, detects columns and the mapping, and previews the rows', async () => {
    const res = await upload(owner, workspaceId, CSV);
    expect(res.status).toBe(201);
    expect(res.headers.location).toBe(
      `/api/v1/workspaces/${workspaceId}/imports/${res.body.import.id}`,
    );
    expect(res.body.import).toMatchObject({
      fileName: 'leads.csv',
      status: 'MAPPING',
      encoding: 'utf-8',
      columns: ['Email', 'First Name', 'Last Name', 'Job Title', 'Company', 'Website'],
      mapping: {
        Email: 'email',
        'First Name': 'firstName',
        'Last Name': 'lastName',
        'Job Title': 'title',
        Company: 'companyName',
        Website: 'companyWebsite',
      },
      progress: { rowCount: 2, rowsProcessed: 0 },
    });
    expect(res.body.preview.rows).toEqual([
      ['ann@acme.io', 'Ann', 'Lee', 'CEO', 'Acme', 'acme.io'],
      ['bo@acme.io', 'Bo', 'Ng', 'CTO', 'Acme', 'acme.io'],
    ]);
    const row = await h.prisma.importBatch.findUniqueOrThrow({ where: { id: res.body.import.id } });
    expect(row.fileStorageKey).toBe(fileKey(workspaceId, 'imports', row.id));
    expect(row.fileSha256).toMatch(/^[0-9a-f]{64}$/);
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId, action: 'import.uploaded', targetId: row.id },
    });
    expect(audit?.actorUserId).toBe(owner.id);
  });

  it('decodes windows-1252 files and strips a UTF-8 BOM', async () => {
    const latin = Buffer.concat([
      Buffer.from('Name,Email\r\nM'),
      Buffer.from([0xfc]),
      Buffer.from('ller,m@acme.io\r\n'),
    ]);
    const res = await upload(owner, workspaceId, latin);
    expect(res.status).toBe(201);
    expect(res.body.import.encoding).toBe('windows-1252');
    expect(res.body.preview.rows[0][0]).toBe('Müller');
    const bom = await upload(
      owner,
      workspaceId,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(CSV)]),
    );
    expect(bom.body.import.columns[0]).toBe('Email');
  });

  it('keeps formula-looking cells as plain text in the preview', async () => {
    const res = await upload(owner, workspaceId, 'Email,Title\r\na@acme.io,=1+1\r\n');
    expect(res.body.preview.rows[0]).toEqual(['a@acme.io', '=1+1']);
  });

  it('rejects files that are not CSV, binary, malformed, too long or too large', async () => {
    const notCsv = await upload(owner, workspaceId, CSV, 'leads.xlsx');
    expect(notCsv.status).toBe(422);
    expect(notCsv.body.reason).toBe('NOT_CSV');

    const binary = await upload(
      owner,
      workspaceId,
      Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01]),
    );
    expect(binary.status).toBe(422);
    expect(binary.body.reason).toBe('NOT_CSV');

    const malformed = await upload(owner, workspaceId, 'Email,Name\r\na@x.io,"open\r\n');
    expect(malformed.status).toBe(422);
    expect(malformed.body.reason).toBe('MALFORMED');

    const rows = Array.from({ length: 50_001 }, (_, i) => `u${i}@acme.io`).join('\r\n');
    const tooMany = await upload(owner, workspaceId, `Email\r\n${rows}\r\n`);
    expect(tooMany.status).toBe(422);
    expect(tooMany.body.reason).toBe('TOO_MANY_ROWS');

    const big = Buffer.alloc(20 * 1024 * 1024 + 10, 'a');
    const tooLarge = await upload(
      owner,
      workspaceId,
      Buffer.concat([Buffer.from('Email\r\n'), big]),
    );
    expect(tooLarge.status).toBe(413);

    // Nothing left behind for rejected files.
    const kept = await h.prisma.importBatch.count({
      where: { workspaceId, fileName: 'leads.xlsx' },
    });
    expect(kept).toBe(0);
  });

  it('needs a file in a multipart body', async () => {
    const res = await owner.client.post(ws('/imports'), { file: 'nope' }, idem());
    expect(res.status).toBe(400);
  });

  it('replays an upload with the same Idempotency-Key instead of storing it twice', async () => {
    const key = idem()['Idempotency-Key'];
    const first = await upload(owner, workspaceId, CSV, 'once.csv', key);
    const second = await upload(owner, workspaceId, CSV, 'once.csv', key);
    expect(second.body.import.id).toBe(first.body.import.id);
    expect(await h.prisma.importBatch.count({ where: { workspaceId, fileName: 'once.csv' } })).toBe(
      1,
    );
  });
});

describe('mapping, attestation and start (DISC-04 AC1/AC2)', () => {
  it('refuses a mapping without email or name, and a field mapped twice', async () => {
    const batch = await uploaded();
    const none = await owner.client.patch(ws(`/imports/${batch.id}`), {
      mapping: { 'Job Title': 'title' },
    });
    expect(none.status).toBe(422);
    expect(none.body.reason).toBe('NO_EMAIL_OR_NAME');
    const twice = await owner.client.patch(ws(`/imports/${batch.id}`), {
      mapping: { Email: 'email', Company: 'email' },
    });
    expect(twice.status).toBe(400);
  });

  it('blocks the import without the attestation, then starts it with one', async () => {
    const batch = await uploaded();
    const missing = await owner.client.post(
      ws(`/imports/${batch.id}/start`),
      { mapping: batch.mapping },
      idem(),
    );
    expect(missing.status).toBe(400);
    const short = await owner.client.post(
      ws(`/imports/${batch.id}/start`),
      { mapping: batch.mapping, lawfulBasis: 'CONSENT', sourceDescription: 'CRM' },
      idem(),
    );
    expect(short.status).toBe(400);

    const started = await owner.client.post(
      ws(`/imports/${batch.id}/start`),
      { mapping: batch.mapping, ...attestation },
      idem(),
    );
    expect(started.status).toBe(202);
    expect(started.body).toMatchObject({
      status: 'QUEUED',
      lawfulBasis: 'CUSTOMER_PROVIDED',
      sourceDescription: attestation.sourceDescription,
    });
    const row = await h.prisma.importBatch.findUniqueOrThrow({ where: { id: batch.id } });
    expect(row.attestedByUserId).toBe(owner.id);
    const source = await h.prisma.dataSource.findUniqueOrThrow({
      where: { id: row.dataSourceId! },
    });
    expect(source).toMatchObject({
      type: 'CSV_IMPORT',
      provider: 'csv_import',
      importBatchId: batch.id,
    });
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId, action: 'import.started', targetId: batch.id },
    });
    expect(audit?.metadata).toMatchObject({ lawfulBasis: 'CUSTOMER_PROVIDED' });

    // One import at a time per workspace; a started import cannot be changed.
    const other = await uploaded();
    const busy = await owner.client.post(
      ws(`/imports/${other.id}/start`),
      { mapping: other.mapping, ...attestation },
      idem(),
    );
    expect(busy.status).toBe(409);
    const again = await owner.client.patch(ws(`/imports/${batch.id}`), { mapping: batch.mapping });
    expect(again.status).toBe(409);

    // Free the slot for the next tests.
    await h.prisma.importBatch.update({
      where: { id: batch.id },
      data: { status: 'COMPLETED', finishedAt: new Date() },
    });
  });

  it('refuses to start at the stored-contact limit (402)', async () => {
    const batch = await uploaded();
    const limit = await h.prisma.entitlement.create({
      data: { workspaceId, key: 'contactsStored', value: 0n, source: 'OVERRIDE', reason: 'test' },
    });
    const res = await owner.client.post(
      ws(`/imports/${batch.id}/start`),
      { mapping: batch.mapping, ...attestation },
      idem(),
    );
    expect(res.status).toBe(402);
    expect(res.body.limit).toMatchObject({ key: 'contactsStored', limit: 0 });
    await h.prisma.entitlement.delete({ where: { id: limit.id } });
  });

  it('discards an upload that was never started', async () => {
    const batch = await uploaded();
    const res = await owner.client.delete(ws(`/imports/${batch.id}`));
    expect(res.status).toBe(204);
    const row = await h.prisma.importBatch.findUniqueOrThrow({ where: { id: batch.id } });
    expect(row.status).toBe('EXPIRED');
  });
});

describe('progress, history, report and leads (DISC-04 AC3/AC4)', () => {
  it('lists started imports and serves the error report as a safe CSV download', async () => {
    const batch = await uploaded();
    const reportKey = fileKey(workspaceId, 'reports', String(batch.id));
    await mkdir(path.dirname(path.join(storage, reportKey)), { recursive: true });
    await writeFile(
      path.join(storage, reportKey),
      'row,reason\r\n2,The email address is not valid.\r\n',
    );
    await h.prisma.importBatch.update({
      where: { id: batch.id },
      data: {
        status: 'COMPLETED',
        finishedAt: new Date(),
        errorReportKey: reportKey,
        lawfulBasis: 'CONSENT',
        sourceDescription: 'Event attendees who opted in',
        attestedByUserId: owner.id,
        attestedAt: new Date(),
      },
    });
    const list = await owner.client.get(ws('/imports'));
    expect(list.status).toBe(200);
    expect(list.body.data.some((i: { id: string }) => i.id === batch.id)).toBe(true);
    const one = await owner.client.get(ws(`/imports/${batch.id}`));
    expect(one.headers['cache-control']).toBe('no-store');
    expect(one.body.hasErrorReport).toBe(true);

    const report = await owner.client.get(ws(`/imports/${batch.id}/error-report`));
    expect(report.status).toBe(200);
    expect(report.headers['content-type']).toContain('text/csv');
    expect(report.headers['content-disposition']).toBe('attachment; filename="leads-errors.csv"');
    expect(report.headers['x-content-type-options']).toBe('nosniff');
    expect(report.text).toContain('2,The email address is not valid.');

    const none = await owner.client.get(ws(`/imports/${(await uploaded()).id}/error-report`));
    expect(none.status).toBe(404);
  });

  it('filters leads by the import that created them ("View leads")', async () => {
    const batch = await uploaded();
    const icp = await h.prisma.icp.create({
      data: {
        workspaceId,
        businessProfileId: (
          await h.prisma.businessProfile.create({
            data: {
              workspaceId,
              name: 'Imp',
              websiteUrl: 'https://imp.example',
              domain: `imp-${randomBytes(3).toString('hex')}.example`,
            },
          })
        ).id,
        name: 'Imported',
        status: 'ACTIVE',
      },
    });
    const contact = await h.prisma.contact.create({
      data: { workspaceId, fullName: 'Imp Person', lawfulBasis: 'CONSENT', source: 'IMPORT' },
    });
    await h.prisma.lead.create({
      data: { workspaceId, contactId: contact.id, icpId: icp.id, importBatchId: batch.id },
    });
    const res = await owner.client.get(ws(`/leads?importBatchId=${batch.id}`));
    expect(res.body.data.map((l: { contact: { id: string } }) => l.contact.id)).toEqual([
      contact.id,
    ]);
  });
});

describe('roles (SECURITY §3.2: prospects.import)', () => {
  it('lets a Member import; Read-only can read the history but not upload or start', async () => {
    const batch = await uploaded(member);
    expect(batch.status).toBe('MAPPING');
    expect((await upload(reader, workspaceId, CSV)).status).toBe(403);
    expect(
      (await reader.client.patch(ws(`/imports/${batch.id}`), { mapping: batch.mapping })).status,
    ).toBe(403);
    expect(
      (
        await reader.client.post(
          ws(`/imports/${batch.id}/start`),
          { mapping: batch.mapping, ...attestation },
          idem(),
        )
      ).status,
    ).toBe(403);
    expect((await reader.client.delete(ws(`/imports/${batch.id}`))).status).toBe(403);
    expect((await reader.client.get(ws(`/imports/${batch.id}/preview`))).status).toBe(403);
    expect((await reader.client.get(ws(`/imports/${batch.id}/error-report`))).status).toBe(403);
    expect((await reader.client.get(ws('/imports'))).status).toBe(200);
    expect((await reader.client.get(ws(`/imports/${batch.id}`))).status).toBe(200);
  });
});

describe('cross-tenant isolation', () => {
  it('returns 404 for another workspace’s imports on every route', async () => {
    const batch = await uploaded();
    const victim = (p: string) => `/workspaces/${workspaceId}${p}`;
    const c = outsider.client;
    for (const res of [
      await upload(outsider, workspaceId, CSV),
      await c.get(victim('/imports')),
      await c.get(victim(`/imports/${batch.id}`)),
      await c.get(victim(`/imports/${batch.id}/preview`)),
      await c.patch(victim(`/imports/${batch.id}`), { mapping: batch.mapping }),
      await c.post(
        victim(`/imports/${batch.id}/start`),
        { mapping: batch.mapping, ...attestation },
        idem(),
      ),
      await c.delete(victim(`/imports/${batch.id}`)),
      await c.get(victim(`/imports/${batch.id}/error-report`)),
    ]) {
      expect(res.status).toBe(404);
    }
    const own = (p: string) => `/workspaces/${outsiderWorkspaceId}${p}`;
    expect((await c.get(own(`/imports/${batch.id}`))).status).toBe(404);
    expect((await c.get(own(`/imports/${batch.id}/error-report`))).status).toBe(404);
    expect((await c.delete(own(`/imports/${batch.id}`))).status).toBe(404);
  });
});
