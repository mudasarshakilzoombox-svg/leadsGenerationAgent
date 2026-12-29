import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { QUEUE_NAMES } from '@lga/contracts';
import {
  FILE_STORAGE,
  type FileStorage,
  fileKey,
  ImportJobs,
  loadWorkerEnv,
  PrismaService,
  QueueRegistry,
  readableOf,
  syncCatalogs,
  uuidv7,
} from '@lga/core';
import { sleep } from '@lga/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';

/**
 * CSV import end to end on real PostgreSQL and Valkey (PRD DISC-04, ADR-0048): a queued import is
 * picked up by the `discovery` queue worker, its rows become contacts with provenance, the
 * original file is deleted and the error report is kept.
 */
describe('CSV import worker', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  let files: FileStorage;
  let workspaceId: string;
  let storage: string;

  beforeAll(async () => {
    storage = await mkdtemp(path.join(tmpdir(), 'lga-worker-imports-'));
    const env = loadWorkerEnv({
      ...process.env,
      APP_ENV: 'test',
      LOG_LEVEL: 'warn',
      INTEGRATIONS_MODE: 'fake',
      HEARTBEAT_INTERVAL_MS: '60000',
      FILE_STORAGE_DIR: storage,
    });
    app = await Test.createTestingModule({
      imports: [WorkerModule.forRoot(env, { healthServer: false })],
    }).compile();
    await app.init();
    prisma = app.get(PrismaService);
    files = app.get<FileStorage>(FILE_STORAGE);
    await syncCatalogs(prisma);
    await app.get(QueueRegistry).get(QUEUE_NAMES.discovery).drain(true);
    workspaceId = (
      await prisma.workspace.create({
        data: {
          name: 'Import Tenant',
          slug: `imp-it-${randomBytes(4).toString('hex')}`,
          planKey: 'trial',
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await app.get(QueueRegistry).get(QUEUE_NAMES.discovery).drain(true);
    await app.close();
    await rm(storage, { recursive: true, force: true });
  });

  it('imports a queued CSV through the queue', async () => {
    const id = uuidv7();
    const key = fileKey(workspaceId, 'imports', id);
    const csv =
      'Email,Name\r\nann@acme.io,Ann Lee\r\nbad-email,Bo Ng\r\nchris@acme.io,Chris Day\r\n';
    const stored = await files.put(key, readableOf(csv));
    await prisma.importBatch.create({
      data: {
        id,
        workspaceId,
        fileName: 'leads.csv',
        fileStorageKey: key,
        fileSha256: stored.sha256,
        fileSizeBytes: stored.size,
        status: 'MAPPING',
        encoding: 'utf-8',
        columns: ['Email', 'Name'],
        columnMapping: { Email: 'email', Name: 'fullName' },
        rowCount: 3,
      },
    });
    const source = await prisma.dataSource.create({
      data: {
        workspaceId,
        type: 'CSV_IMPORT',
        provider: 'csv_import',
        importBatchId: id,
        lawfulBasis: 'CONSENT',
        retrievedAt: new Date(),
      },
    });
    await prisma.importBatch.update({
      where: { id },
      data: {
        status: 'QUEUED',
        dataSourceId: source.id,
        lawfulBasis: 'CONSENT',
        sourceDescription: 'Event attendees who opted in',
        attestedByUserId: uuidv7(),
        attestedAt: new Date(),
      },
    });
    expect(
      await app
        .get(ImportJobs)
        .enqueue({ workspaceId, importId: id, actorUserId: null, requestId: 'worker-it' }),
    ).toBe(true);

    let status = 'QUEUED';
    for (let i = 0; i < 100 && status !== 'COMPLETED' && status !== 'FAILED'; i++) {
      await sleep(200);
      status = (await prisma.importBatch.findUniqueOrThrow({ where: { id } })).status;
    }
    let done = await prisma.importBatch.findUniqueOrThrow({ where: { id } });
    // The error report is attached just after the status changes.
    for (let i = 0; i < 25 && !done.errorReportKey; i++) {
      await sleep(200);
      done = await prisma.importBatch.findUniqueOrThrow({ where: { id } });
    }
    expect(done).toMatchObject({ status: 'COMPLETED', rowsImported: 2, rowsFailed: 1 });
    expect(
      await prisma.contact.count({
        where: { workspaceId, source: 'IMPORT', lawfulBasis: 'CONSENT' },
      }),
    ).toBe(2);
    expect(
      await prisma.fieldProvenance.count({ where: { workspaceId, dataSourceId: source.id } }),
    ).toBeGreaterThan(4);
    expect(await files.exists(key)).toBe(false);
    expect(done.errorReportKey).toBe(fileKey(workspaceId, 'reports', id));
    expect(await files.exists(done.errorReportKey!)).toBe(true);
  });
});
