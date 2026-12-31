// CSV import runner (P2.4, PRD DISC-04, ADR-0048) against real PostgreSQL with a temporary file
// store: a 10,000-row file imports with exact counters and full provenance; duplicates by email
// and by name + company; blank fields filled, never overwritten; suppressed rows never stored;
// webmail skipped; the plan's contact limit reached mid-import; resume after a crash; the error
// report; the original file deleted; and the stuck / files-purge reconcilers.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { ColumnMapping } from '@lga/contracts';
import type { Redis } from 'ioredis';
import type { PinoLogger } from 'nestjs-pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BaseServerEnv } from '../../src/config/env.js';
import { uuidv7 } from '../../src/database/uuidv7.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { AuditService } from '../../src/modules/audit/audit.service.js';
import { EntitlementService } from '../../src/modules/billing/index.js';
import { SuppressionChecker, suppressionEmailHash } from '../../src/modules/compliance/index.js';
import {
  ImportFilesPurgeReconciler,
  type ImportJobs,
  ImportRunner,
  ImportStuckReconciler,
} from '../../src/modules/prospecting/index.js';
import { fileKey, LocalFileStorage, readableOf } from '../../src/platform/files/index.js';
import { createTenantClient } from '../../src/tenancy/tenant-client.js';
import {
  asPrismaService,
  createTenantFixture,
  createTestPrisma,
  destroyTenantFixture,
  type TenantFixture,
} from './fixtures.js';

const PEPPER = 'csv-import-int-test-email-pepper-0123456789';
const env = { APP_ENV: 'test', EMAIL_HASH_PEPPER: PEPPER } as BaseServerEnv;
const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setContext: vi.fn(),
} as unknown as PinoLogger;
const MAPPING: ColumnMapping = {
  Email: 'email',
  'First name': 'firstName',
  'Last name': 'lastName',
  Title: 'title',
  Company: 'companyName',
  Website: 'companyWebsite',
  Country: 'country',
};
const HEADER = 'Email,First name,Last name,Title,Company,Website,Country\r\n';

let prisma: PrismaClient;
let W: TenantFixture;
let root: string;
let files: LocalFileStorage;
let runner: ImportRunner;

async function queuedImport(
  csv: string,
  options: {
    icpId?: string;
    mapping?: ColumnMapping;
    lawfulBasis?: 'CONSENT' | 'CUSTOMER_PROVIDED';
  } = {},
) {
  const id = uuidv7();
  const key = fileKey(W.workspaceId, 'imports', id);
  const stored = await files.put(key, readableOf(csv));
  const rowCount = csv.split('\r\n').filter(Boolean).length - 1;
  await prisma.importBatch.create({
    data: {
      id,
      workspaceId: W.workspaceId,
      fileName: 'leads.csv',
      fileStorageKey: key,
      fileSha256: stored.sha256,
      fileSizeBytes: stored.size,
      status: 'MAPPING',
      encoding: 'utf-8',
      columns: Object.keys(options.mapping ?? MAPPING),
      columnMapping: options.mapping ?? MAPPING,
      rowCount,
      createdByUserId: W.ownerId,
    },
  });
  const source = await prisma.dataSource.create({
    data: {
      workspaceId: W.workspaceId,
      type: 'CSV_IMPORT',
      provider: 'csv_import',
      importBatchId: id,
      lawfulBasis: options.lawfulBasis ?? 'CUSTOMER_PROVIDED',
      retrievedAt: new Date(),
      actorUserId: W.ownerId,
    },
  });
  await prisma.importBatch.update({
    where: { id },
    data: {
      status: 'QUEUED',
      icpId: options.icpId ?? null,
      dataSourceId: source.id,
      lawfulBasis: options.lawfulBasis ?? 'CUSTOMER_PROVIDED',
      sourceDescription: 'Our CRM export',
      attestedByUserId: W.ownerId,
      attestedAt: new Date(),
    },
  });
  return { id, key, sourceId: source.id };
}

const ref = (importId: string) => ({
  workspaceId: W.workspaceId,
  importId,
  actorUserId: W.ownerId,
  requestId: 'test',
});
const batch = (id: string) => prisma.importBatch.findUniqueOrThrow({ where: { id } });

beforeAll(() => {
  prisma = createTestPrisma();
});

beforeEach(async () => {
  W = await createTenantFixture(prisma, 'csv-import');
  root = await mkdtemp(path.join(tmpdir(), 'lga-import-'));
  files = new LocalFileStorage(root);
  const service = asPrismaService(prisma);
  runner = new ImportRunner(
    service,
    files,
    new SuppressionChecker(service, env),
    new EntitlementService(service, {} as Redis, env, logger, new AuditService(service)),
    new EventEmitter2(),
    logger,
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  await destroyTenantFixture(prisma, W);
  await rm(root, { recursive: true, force: true });
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('ImportRunner', () => {
  it('imports 10,000 rows with exact counters, full provenance and a clean report', async () => {
    await prisma.entitlement.create({
      data: {
        workspaceId: W.workspaceId,
        key: 'contactsStored',
        value: 50_000n,
        source: 'OVERRIDE',
      },
    });
    const rows = Array.from(
      { length: 10_000 },
      (_, i) =>
        `person${i}@company${i % 400}.example,First${i},Last${i},Manager,Company ${i % 400},https://company${i % 400}.example,Germany`,
    );
    const { id, key, sourceId } = await queuedImport(HEADER + rows.join('\r\n') + '\r\n');

    await expect(runner.run(ref(id))).resolves.toBe('completed');

    expect(await batch(id)).toMatchObject({
      status: 'COMPLETED',
      rowCount: 10_000,
      rowsProcessed: 10_000,
      rowsImported: 10_000,
      rowsUpdated: 0,
      rowsDuplicate: 0,
      rowsFailed: 0,
      errorReportKey: null,
      errorCode: null,
    });
    const contacts = await prisma.contact.findMany({
      where: { workspaceId: W.workspaceId, source: 'IMPORT' },
      select: { id: true, lawfulBasis: true, country: true, companyId: true, emailStatus: true },
    });
    expect(contacts).toHaveLength(10_000);
    expect(contacts.every((c) => c.lawfulBasis === 'CUSTOMER_PROVIDED' && c.country === 'DE')).toBe(
      true,
    );
    expect(contacts.every((c) => c.companyId !== null && c.emailStatus === 'UNVERIFIED')).toBe(
      true,
    );
    const domains = Array.from({ length: 400 }, (_, i) => `company${i}.example`);
    expect(
      await prisma.company.count({
        where: { workspaceId: W.workspaceId, domain: { in: domains } },
      }),
    ).toBe(400);
    // Provenance: email, firstName, lastName, fullName, title, country on every contact.
    const provenance = await prisma.fieldProvenance.groupBy({
      by: ['field'],
      where: { workspaceId: W.workspaceId, dataSourceId: sourceId, contactId: { not: null } },
      _count: { _all: true },
    });
    const byField = Object.fromEntries(provenance.map((p) => [p.field, p._count._all]));
    for (const field of ['email', 'firstName', 'lastName', 'fullName', 'title', 'country']) {
      expect(byField[field], field).toBe(10_000);
    }
    expect(await files.exists(key)).toBe(false); // original deleted when done
  }, 300_000);

  it('dedupes by email and by name + company, fills blanks only, and creates leads for the ICP', async () => {
    const company = await prisma.company.create({
      data: { workspaceId: W.workspaceId, name: 'Acme', domain: 'acme.io' },
    });
    await prisma.contact.create({
      data: {
        workspaceId: W.workspaceId,
        companyId: company.id,
        email: 'ann@acme.io',
        emailNormalized: 'ann@acme.io',
        firstName: 'Ann',
        lastName: 'Lee',
        title: 'Head of Sales',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'MANUAL',
      },
    });
    await prisma.contact.create({
      data: {
        workspaceId: W.workspaceId,
        companyId: company.id,
        firstName: 'Bo',
        lastName: 'Ng',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'MANUAL',
      },
    });
    await prisma.icp.update({ where: { id: W.ids.icp }, data: { status: 'ACTIVE' } });
    const csv =
      HEADER +
      // same email: title kept (not overwritten), country filled → updated
      'ANN@acme.io,Ann,Lee,CEO,Acme,acme.io,France\r\n' +
      // same name at the same company, no new field → duplicate
      ',Bo,Ng,,Acme,acme.io,\r\n' +
      // new
      'cy@acme.io,Cy,Day,CTO,Acme,acme.io,\r\n' +
      // the same new person twice in one file → duplicate
      'cy@acme.io,Cy,Day,CTO,Acme,acme.io,\r\n';
    const { id } = await queuedImport(csv, { icpId: W.ids.icp });
    await runner.run(ref(id));

    expect(await batch(id)).toMatchObject({ rowsImported: 1, rowsUpdated: 1, rowsDuplicate: 2 });
    const ann = await prisma.contact.findFirstOrThrow({
      where: { workspaceId: W.workspaceId, emailNormalized: 'ann@acme.io' },
    });
    expect(ann).toMatchObject({ title: 'Head of Sales', country: 'FR', source: 'MANUAL' });
    expect(
      await prisma.contact.count({ where: { workspaceId: W.workspaceId, companyId: company.id } }),
    ).toBe(3);
    expect(
      await prisma.lead.count({ where: { workspaceId: W.workspaceId, importBatchId: id } }),
    ).toBe(3);
  });

  it('a row matching a do-not-contact person fills blanks but creates no lead (Gate 2 F2)', async () => {
    const company = await prisma.company.create({
      data: { workspaceId: W.workspaceId, name: 'Acme', domain: 'acme.io' },
    });
    const dnc = await prisma.contact.create({
      data: {
        workspaceId: W.workspaceId,
        companyId: company.id,
        email: 'dee@acme.io',
        emailNormalized: 'dee@acme.io',
        firstName: 'Dee',
        lastName: 'Fox',
        status: 'DO_NOT_CONTACT',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'MANUAL',
      },
    });
    await prisma.icp.update({ where: { id: W.ids.icp }, data: { status: 'ACTIVE' } });
    const csv =
      HEADER +
      'dee@acme.io,Dee,Fox,CFO,Acme,acme.io,France\r\n' +
      'eve@acme.io,Eve,Gray,CTO,Acme,acme.io,\r\n';
    const { id } = await queuedImport(csv, { icpId: W.ids.icp });
    await runner.run(ref(id));

    expect(await batch(id)).toMatchObject({ rowsImported: 1, rowsUpdated: 1 });
    expect(await prisma.contact.findUniqueOrThrow({ where: { id: dnc.id } })).toMatchObject({
      title: 'CFO',
      country: 'FR',
      status: 'DO_NOT_CONTACT',
    });
    expect(
      await prisma.lead.count({ where: { workspaceId: W.workspaceId, contactId: dnc.id } }),
    ).toBe(0);
    expect(
      await prisma.lead.count({ where: { workspaceId: W.workspaceId, importBatchId: id } }),
    ).toBe(1);
  });

  it('never stores suppressed rows, skips webmail, fails invalid rows and reports each one', async () => {
    await prisma.suppression.createMany({
      data: [
        { workspaceId: W.workspaceId, domain: 'blocked.io', reason: 'COMPETITOR' },
        {
          workspaceId: W.workspaceId,
          emailHash: suppressionEmailHash('Gone@ok.io', PEPPER),
          reason: 'UNSUBSCRIBED',
        },
      ],
    });
    const csv =
      HEADER +
      'gone@ok.io,Gone,Person,,,,\r\n' + // row 2: suppressed address
      'x@blocked.io,Xi,Blocked,,,,\r\n' + // row 3: suppressed domain
      'pat@gmail.com,Pat,Home,,,,\r\n' + // row 4: webmail
      'not-an-email,,,,,,\r\n' + // row 5: invalid
      ',,,CEO,,,\r\n' + // row 6: no email and no name
      'ok@ok.io,Ok,Person,"=HYPERLINK(""http://evil"",""x"")",,,\r\n'; // row 7: imported as text
    const { id } = await queuedImport(csv);
    await runner.run(ref(id));

    const done = await batch(id);
    expect(done).toMatchObject({
      rowsImported: 1,
      rowsSuppressed: 2,
      rowsSkipped: 1,
      rowsFailed: 2,
      errorReportKey: fileKey(W.workspaceId, 'reports', id),
    });
    const emails = (
      await prisma.contact.findMany({ where: { workspaceId: W.workspaceId, source: 'IMPORT' } })
    ).map((c) => c.email);
    expect(emails).toEqual(['ok@ok.io']);
    const title = (
      await prisma.contact.findFirstOrThrow({
        where: { workspaceId: W.workspaceId, email: 'ok@ok.io' },
      })
    ).title;
    expect(title).toBe('=HYPERLINK("http://evil","x")');
    const report = await text(await files.get(done.errorReportKey!));
    expect(report.split('\r\n').filter(Boolean)).toEqual([
      'row,reason',
      '2,On your suppression list.',
      '3,On your suppression list.',
      '4,Personal email address; business contacts only.',
      '5,The email address is not valid.',
      '6,Missing both email and name.',
    ]);
  });

  it('stops creating contacts at the plan limit and reports the rest (CONTACT_LIMIT)', async () => {
    const used = await prisma.contact.count({
      where: { workspaceId: W.workspaceId, deletedAt: null },
    });
    await prisma.entitlement.create({
      data: {
        workspaceId: W.workspaceId,
        key: 'contactsStored',
        value: BigInt(used + 3),
        source: 'OVERRIDE',
      },
    });
    const rows = Array.from({ length: 5 }, (_, i) => `p${i}@lim.io,P${i},Q,,,,`);
    const { id } = await queuedImport(HEADER + rows.join('\r\n') + '\r\n');
    await expect(runner.run(ref(id))).resolves.toBe('completed');
    const done = await batch(id);
    expect(done).toMatchObject({ rowsImported: 3, rowsSkipped: 2, errorCode: 'CONTACT_LIMIT' });
    const report = await text(await files.get(done.errorReportKey!));
    expect(report).toContain('5,Not imported');
    expect(report).toContain('6,Not imported');
  });

  it('an import and another writer fill the plan exactly, never past it (ADR-0070)', async () => {
    const where = { workspaceId: W.workspaceId, deletedAt: null };
    const limit = (await prisma.contact.count({ where })) + 300;
    await prisma.entitlement.create({
      data: {
        workspaceId: W.workspaceId,
        key: 'contactsStored',
        value: BigInt(limit),
        source: 'OVERRIDE',
      },
    });
    const rows = Array.from({ length: 600 }, (_, i) => `a${i}@race.io,A${i},Q,,,,`);
    const { id } = await queuedImport(HEADER + rows.join('\r\n') + '\r\n');
    const service = asPrismaService(prisma);
    const entitlements = new EntitlementService(
      service,
      {} as Redis,
      env,
      logger,
      new AuditService(service),
    );
    let added = 0;
    const others = async () => {
      for (let i = 0; i < 40; i++) {
        await createTenantClient(prisma, W.workspaceId).$transaction(
          async (tx) => {
            const { left } = await entitlements.room(tx, W.workspaceId, 'contactsStored', () =>
              tx.contact.count({ where }),
            );
            if (left < 1) return;
            await tx.contact.create({
              data: {
                workspaceId: W.workspaceId,
                fullName: `M${i}`,
                source: 'MANUAL',
                lawfulBasis: 'CUSTOMER_PROVIDED',
              },
            });
            added++;
          },
          { maxWait: 15_000, timeout: 15_000 },
        );
      }
    };
    await Promise.all([runner.run(ref(id)), others()]);
    const done = await batch(id);
    expect(added).toBeGreaterThan(0);
    expect(done.rowsImported + added).toBe(300);
    expect(done.rowsImported + done.rowsSkipped).toBe(600);
    expect(await prisma.contact.count({ where })).toBe(limit);
  });

  it('resumes after a crash mid-file without duplicates', async () => {
    const rows = Array.from({ length: 600 }, (_, i) => `r${i}@res.io,R${i},S,,,,`);
    const { id } = await queuedImport(HEADER + rows.join('\r\n') + '\r\n');
    // The first batch commits, then the worker dies during the second.
    type Batch = (...args: unknown[]) => Promise<void>;
    const realBatch = (ImportRunner.prototype as unknown as { batch: Batch }).batch;
    let calls = 0;
    const spy = vi
      .spyOn(runner as unknown as { batch: Batch }, 'batch')
      .mockImplementation(function (...args: unknown[]) {
        calls++;
        if (calls === 2) return Promise.reject(new Error('worker crashed'));
        return realBatch.apply(runner, args);
      });
    await expect(runner.run(ref(id))).rejects.toThrow('worker crashed');
    expect((await batch(id)).rowsProcessed).toBe(250);
    spy.mockRestore();

    await expect(runner.run(ref(id))).resolves.toBe('completed');
    expect(await batch(id)).toMatchObject({ rowsProcessed: 600, rowsImported: 600 });
    expect(
      await prisma.contact.count({ where: { workspaceId: W.workspaceId, source: 'IMPORT' } }),
    ).toBe(600);
  });

  it('fails clearly when the file is gone, and skips imports that are not queued', async () => {
    const { id, key } = await queuedImport(HEADER + 'a@b.io,A,B,,,,\r\n');
    await files.delete(key);
    await expect(runner.run(ref(id))).resolves.toBe('failed');
    expect(await batch(id)).toMatchObject({ status: 'FAILED', errorCode: 'FILE_MISSING' });
    await expect(runner.run(ref(id))).resolves.toBe('skipped');
  });
});

describe('import reconcilers', () => {
  it('re-drives a lost import and fails one that keeps getting stuck', async () => {
    const lost = await queuedImport(HEADER + 'a@b.io,A,B,,,,\r\n');
    const old = new Date(Date.now() - 60 * 60_000);
    await prisma.$executeRaw`UPDATE import_batches SET updated_at = ${old} WHERE id = ${lost.id}::uuid`;
    const enqueue = vi.fn(() => Promise.resolve(true));
    const jobs = { state: vi.fn(() => Promise.resolve(null)), enqueue } as unknown as ImportJobs;
    const reconciler = new ImportStuckReconciler(asPrismaService(prisma), jobs, runner);
    await reconciler.run();
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ importId: lost.id }), 1);

    await prisma.$executeRaw`UPDATE import_batches SET status = 'PROCESSING', recoveries = 3, updated_at = ${old} WHERE id = ${lost.id}::uuid`;
    await reconciler.run();
    expect(await batch(lost.id)).toMatchObject({ status: 'FAILED', errorCode: 'STUCK' });
  });

  it('expires unstarted uploads after 24 h and deletes reports after 30 days', async () => {
    const draftId = uuidv7();
    const draftKey = fileKey(W.workspaceId, 'imports', draftId);
    await files.put(draftKey, readableOf('Email\r\na@b.io\r\n'));
    await prisma.importBatch.create({
      data: {
        id: draftId,
        workspaceId: W.workspaceId,
        fileName: 'x.csv',
        fileStorageKey: draftKey,
        fileSha256: 'a'.repeat(64),
        fileSizeBytes: 10,
        status: 'MAPPING',
        createdAt: new Date(Date.now() - 25 * 60 * 60_000),
      },
    });
    const done = await queuedImport(HEADER + 'bad,,,,,,\r\n');
    await runner.run(ref(done.id));
    const reportKey = (await batch(done.id)).errorReportKey!;
    await prisma.importBatch.update({
      where: { id: done.id },
      data: { finishedAt: new Date(Date.now() - 31 * 24 * 60 * 60_000) },
    });

    await new ImportFilesPurgeReconciler(asPrismaService(prisma), files).run();
    expect(await batch(draftId)).toMatchObject({ status: 'EXPIRED', errorCode: 'EXPIRED' });
    expect(await files.exists(draftKey)).toBe(false);
    expect(await files.exists(reportKey)).toBe(false);
    expect((await batch(done.id)).errorReportKey).toBeNull();
  });
});
