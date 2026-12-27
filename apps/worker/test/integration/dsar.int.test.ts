import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  DsarAddressPurgeReconciler,
  ErasureJournal,
  type ErasureJournalEntry,
  ErasureJournalPendingReconciler,
  ErasureReapplyService,
  loadWorkerEnv,
  PrismaService,
  suppressionEmailHash,
  syncCatalogs,
  uuidv7,
  type WorkerEnv,
} from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';

const DAY = 86_400_000;

/**
 * CMP-04 on the worker (ADR-0059): the erasure journal reconciler, the requester-address purge
 * after 30 days, and `compliance:reapply-erasures` erasing people again after a database restore.
 */
describe('data subject requests (worker)', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  let env: WorkerEnv;
  let journal: ErasureJournal;
  let storage: string;
  let workspaceId: string;
  let otherWorkspaceId: string;

  const hashHex = (email: string) =>
    Buffer.from(suppressionEmailHash(email, env.EMAIL_HASH_PEPPER)).toString('hex');

  async function journalLines(since: Date): Promise<ErasureJournalEntry[]> {
    const out: ErasureJournalEntry[] = [];
    for await (const entry of journal.read(since)) out.push(entry);
    return out;
  }

  async function contact(workspace: string, email: string) {
    return prisma.contact.create({
      data: {
        workspaceId: workspace,
        fullName: 'Restored Person',
        email,
        emailNormalized: email.toLowerCase(),
        lawfulBasis: 'LEGITIMATE_INTEREST',
        source: 'IMPORT',
      },
    });
  }

  async function request(data: {
    type: 'ACCESS' | 'ERASURE' | 'OBJECTION';
    status: 'COMPLETED' | 'REJECTED' | 'IN_PROGRESS';
    closedDaysAgo: number;
    email: string;
    journaled?: boolean;
  }) {
    const closedAt = new Date(Date.now() - data.closedDaysAgo * DAY);
    const receivedAt = new Date(closedAt.getTime() - DAY);
    return prisma.dsarRequest.create({
      data: {
        id: uuidv7(),
        workspaceId,
        type: data.type,
        status: data.status,
        requesterEmailHash: suppressionEmailHash(data.email, env.EMAIL_HASH_PEPPER),
        // Stand-in ciphertext: the reconcilers never decrypt.
        requesterEmailEncrypted: Buffer.from(randomBytes(32)),
        keyVersion: 1,
        receivedAt,
        dueAt: new Date(receivedAt.getTime() + 30 * DAY),
        ...(data.status === 'COMPLETED' ? { completedAt: closedAt } : {}),
        ...(data.status === 'REJECTED' ? { rejectedAt: closedAt, rejectionReason: 'x' } : {}),
        ...(data.journaled ? { journaledAt: closedAt } : {}),
      },
    });
  }

  beforeAll(async () => {
    storage = await mkdtemp(path.join(tmpdir(), 'lga-worker-dsar-'));
    env = loadWorkerEnv({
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
    journal = app.get(ErasureJournal);
    await syncCatalogs(prisma);
    const workspace = (name: string) =>
      prisma.workspace.create({
        data: { name, slug: `dsar-it-${randomBytes(4).toString('hex')}`, planKey: 'trial' },
      });
    workspaceId = (await workspace('DSAR Tenant')).id;
    otherWorkspaceId = (await workspace('DSAR Other')).id;
  });

  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: { in: [workspaceId, otherWorkspaceId] } } });
    await app.close();
    await rm(storage, { recursive: true, force: true });
  });

  it('erasure-journal-pending writes completed erasures missing from the journal', async () => {
    const missed = await request({
      type: 'ERASURE',
      status: 'COMPLETED',
      closedDaysAgo: 0.01,
      email: 'missed@example.com',
    });
    const done = await request({
      type: 'ERASURE',
      status: 'COMPLETED',
      closedDaysAgo: 0.01,
      email: 'done@example.com',
      journaled: true,
    });
    await app.get(ErasureJournalPendingReconciler).run();

    const lines = await journalLines(new Date(Date.now() - DAY));
    expect(lines.filter((l) => l.requestId === missed.id)).toEqual([
      {
        v: 1,
        workspaceId,
        emailHash: hashHex('missed@example.com'),
        requestId: missed.id,
        completedAt: missed.completedAt!.toISOString(),
      },
    ]);
    expect(lines.some((l) => l.requestId === done.id)).toBe(false);
    const after = await prisma.dsarRequest.findUniqueOrThrow({ where: { id: missed.id } });
    expect(after.journaledAt).toBeTruthy();

    // A second run writes nothing more.
    await app.get(ErasureJournalPendingReconciler).run();
    const again = await journalLines(new Date(Date.now() - DAY));
    expect(again.filter((l) => l.requestId === missed.id)).toHaveLength(1);
  });

  it('dsar-address-purge clears the address 30 days after a request closes', async () => {
    const old = await request({
      type: 'ACCESS',
      status: 'COMPLETED',
      closedDaysAgo: 31,
      email: 'old@example.com',
    });
    const oldRejected = await request({
      type: 'OBJECTION',
      status: 'REJECTED',
      closedDaysAgo: 40,
      email: 'old-rejected@example.com',
    });
    const recent = await request({
      type: 'ACCESS',
      status: 'COMPLETED',
      closedDaysAgo: 10,
      email: 'recent@example.com',
    });
    const open = await request({
      type: 'OBJECTION',
      status: 'IN_PROGRESS',
      closedDaysAgo: 45,
      email: 'open@example.com',
    });
    await app.get(DsarAddressPurgeReconciler).run();

    const rows = await prisma.dsarRequest.findMany({
      where: { id: { in: [old.id, oldRejected.id, recent.id, open.id] } },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of [old.id, oldRejected.id]) {
      expect(byId.get(id)).toMatchObject({ requesterEmailEncrypted: null, keyVersion: null });
      expect(byId.get(id)?.addressClearedAt).toBeTruthy();
      // The hash stays.
      expect(byId.get(id)?.requesterEmailHash).toBeTruthy();
    }
    for (const id of [recent.id, open.id]) {
      expect(byId.get(id)?.requesterEmailEncrypted).not.toBeNull();
      expect(byId.get(id)?.addressClearedAt).toBeNull();
    }
  });

  it('compliance:reapply-erasures erases people again after a restore, idempotently', async () => {
    const since = new Date(Date.now() - 60_000);
    // The backup predates the erasure: the person is back, in two workspaces.
    const restored = await contact(workspaceId, 'Back.Again@Example.com');
    const elsewhere = await contact(otherWorkspaceId, 'back.again@example.com');
    const unrelated = await contact(workspaceId, 'stays@example.com');
    await prisma.emailVerification.create({
      data: {
        workspaceId,
        emailNormalized: 'back.again@example.com',
        provider: 'millionverifier',
        result: 'VALID',
        checkedAt: new Date(),
        expiresAt: new Date(Date.now() + 60 * DAY),
      },
    });
    const completedAt = new Date().toISOString();
    await journal.append({
      workspaceId,
      emailHash: hashHex('back.again@example.com'),
      requestId: uuidv7(),
      completedAt,
    });
    // The same line twice (reconciler retry) and a workspace that was purged since.
    await journal.append({
      workspaceId,
      emailHash: hashHex('back.again@example.com'),
      requestId: null,
      completedAt,
    });
    await journal.append({
      workspaceId: uuidv7(),
      emailHash: hashHex('back.again@example.com'),
      requestId: null,
      completedAt,
    });

    const service = app.get(ErasureReapplyService);
    const report = await service.reapply({ since, workspaceId });
    expect(report).toMatchObject({ entries: 2, reapplied: 1, skippedWorkspaces: 0 });
    expect(report.counts).toMatchObject({ contactsDeleted: 1, emailVerificationsDeleted: 1 });

    expect(await prisma.contact.count({ where: { id: restored.id } })).toBe(0);
    expect(await prisma.contact.count({ where: { id: unrelated.id } })).toBe(1);
    // Scoped to the workspace that erased the person.
    expect(await prisma.contact.count({ where: { id: elsewhere.id } })).toBe(1);
    const suppression = await prisma.suppression.findFirstOrThrow({
      where: {
        workspaceId,
        emailHash: suppressionEmailHash('back.again@example.com', env.EMAIL_HASH_PEPPER),
      },
    });
    expect(suppression).toMatchObject({ reason: 'ERASURE_REQUEST', emailNormalized: null });
    const audit = await prisma.auditLog.findMany({
      where: { workspaceId, action: 'dsar.erasure_reapplied' },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: 'SYSTEM', actorUserId: null });
    expect(JSON.stringify(audit)).not.toContain('back.again');

    // Without the workspace filter the purged workspace is skipped; a re-run deletes nothing.
    const all = await service.reapply({ since });
    expect(all.skippedWorkspaces).toBeGreaterThanOrEqual(1);
    expect(all.counts.contactsDeleted ?? 0).toBe(0);
    expect(await prisma.contact.count({ where: { id: elsewhere.id } })).toBe(1);
  });
});
