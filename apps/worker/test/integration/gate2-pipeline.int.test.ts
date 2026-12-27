import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { QUEUE_NAMES } from '@lga/contracts';
import {
  CredentialVault,
  DiscoveryJobs,
  FILE_STORAGE,
  type FileStorage,
  fileKey,
  ImportJobs,
  loadWorkerEnv,
  PrismaService,
  QueueRegistry,
  readableOf,
  ScoringJobs,
  SharedCircuitBreaker,
  SuppressionChecker,
  SuppressionWriter,
  syncCatalogs,
  uuidv7,
  VerificationService,
} from '@lga/core';
import { sleep } from '@lga/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerModule } from '../../src/worker.module.js';

const DAY = 86_400_000;
const QUEUES = [
  QUEUE_NAMES.discovery,
  QUEUE_NAMES.verification,
  QUEUE_NAMES.scoring,
  QUEUE_NAMES.enrichment,
];

/**
 * Gate 2 rehearsal (ROADMAP Phase 2 exit, docs/reviews/GATE-2.md §2) on real PostgreSQL and
 * Valkey with the fake Hunter and fake MillionVerifier: from one active ICP, discovery plus an
 * ICP-targeted CSV import produce at least 200 verified, scored leads through the queues. Planted
 * suppressed addresses and domains, a user-excluded company and an ICP-excluded domain are never
 * admitted or charged; every contact has provenance for every stored field; verification charges
 * exactly 1 credit per definite result (PRD §8.4) and the balance never goes negative.
 */
describe('Gate 2 pipeline rehearsal', () => {
  let app: INestApplicationContext;
  let prisma: PrismaService;
  let files: FileStorage;
  let storage: string;
  let workspaceId: string;
  let icpId: string;
  const GRANT_CREDITS = 600;

  beforeAll(async () => {
    storage = await mkdtemp(path.join(tmpdir(), 'lga-gate2-'));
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
    for (const provider of ['hunter', 'millionverifier'])
      await app.get(SharedCircuitBreaker).reset(provider);
    for (const queue of QUEUES) await app.get(QueueRegistry).get(queue).drain(true);

    workspaceId = (
      await prisma.workspace.create({
        data: {
          name: 'Gate 2 design partner (rehearsal)',
          slug: `gate2-${randomBytes(4).toString('hex')}`,
          planKey: 'trial',
          status: 'ACTIVE',
          // Homepage research uses the AI provider; it is out of this criterion.
          settings: { autoVerify: true, autoResearch: false },
        },
      })
    ).id;
    await prisma.creditGrant.create({
      data: {
        workspaceId,
        source: 'PLAN',
        grantedMillicredits: BigInt(GRANT_CREDITS * 1000),
        remainingMillicredits: BigInt(GRANT_CREDITS * 1000),
        expiresAt: new Date(Date.now() + 30 * DAY),
      },
    });
    const profile = await prisma.businessProfile.create({
      data: {
        workspaceId,
        name: 'Partner',
        websiteUrl: 'https://partner.test/',
        domain: 'partner.test',
      },
    });
    icpId = (
      await prisma.icp.create({
        data: {
          workspaceId,
          businessProfileId: profile.id,
          name: 'Support and sales leaders',
          status: 'ACTIVE',
          firmographics: { industries: ['Software'], countries: ['US', 'GB'] },
          exclusions: { domains: ['competitor.example'], industries: [], countries: [] },
        },
      })
    ).id;
    await prisma.targetSegment.create({
      data: {
        workspaceId,
        icpId,
        name: 'Support leaders',
        titleKeywords: ['Head of Customer Support', 'Support'],
      },
    });
    await prisma.targetSegment.create({
      data: { workspaceId, icpId, name: 'Sales leaders', titleKeywords: ['VP of Sales', 'Sales'] },
    });

    // Planted before any admission: suppressed domains and addresses, a user-excluded company.
    await app.get(SuppressionWriter).add(
      workspaceId,
      [
        { kind: 'DOMAIN', domain: 'orbital-payments.test' },
        { kind: 'DOMAIN', domain: 'suppressed-import.test' },
        ...[1, 2, 3, 4].map((i) => ({
          kind: 'EMAIL' as const,
          email: `blocked${i}@importco-01.test`,
        })),
      ],
      { reason: 'MANUAL', sourceType: 'manual' },
    );
    await prisma.company.create({
      data: {
        workspaceId,
        name: 'Saltmarsh Media',
        domain: 'saltmarsh-media.test',
        status: 'EXCLUDED',
      },
    });
  });

  afterAll(async () => {
    // Verification and scoring can still be finishing a late job: stop taking new ones and let
    // the running ones end before the cascade delete, or the two deadlock.
    const queues = QUEUES.map((name) => app.get(QueueRegistry).get(name));
    for (const queue of queues) {
      await queue.pause();
      await queue.drain(true);
    }
    for (let i = 0; i < 240; i++) {
      const active = await Promise.all(queues.map((q) => q.getActiveCount()));
      if (active.every((n) => n === 0)) break;
      await sleep(250);
    }
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    for (const queue of queues) await queue.resume();
    await app.close();
    await rm(storage, { recursive: true, force: true });
  }, 180_000);

  async function until(label: string, done: () => Promise<boolean>, seconds = 180) {
    for (let i = 0; i < seconds * 4; i++) {
      if (await done()) return;
      await sleep(250);
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  async function discover() {
    const connectionId = uuidv7();
    const sealed = app.get(CredentialVault).seal(workspaceId, connectionId, 'fake_ok_gate2');
    await prisma.providerConnection.create({
      data: {
        id: connectionId,
        workspaceId,
        provider: 'hunter',
        category: 'DATA',
        credentialsEncrypted: sealed.bytes,
        keyVersion: sealed.keyVersion,
        secretHint: sealed.hint,
      },
    });
    const profile = await prisma.icp.findUniqueOrThrow({ where: { id: icpId } });
    const run = await prisma.discoveryRun.create({
      data: {
        workspaceId,
        businessProfileId: profile.businessProfileId,
        icpId,
        provider: 'hunter',
        providerConnectionId: connectionId,
        status: 'QUEUED',
        queryPlan: {
          company: {
            industries: ['Software'],
            countries: [],
            employeeRanges: [],
            revenueRanges: [],
            technologies: [],
            keywords: [],
            excludeIndustries: [],
            excludeCountries: [],
            excludeDomains: ['competitor.example'],
          },
          people: { seniorities: [], departments: [], titleKeywords: [] },
          maxCompanies: 12,
          contactsPerCompany: 10,
        },
      },
    });
    await app
      .get(DiscoveryJobs)
      .enqueue({ workspaceId, runId: run.id, actorUserId: null, requestId: 'gate2' });
    await until('discovery', async () =>
      ['COMPLETED', 'FAILED'].includes(
        (await prisma.discoveryRun.findUniqueOrThrow({ where: { id: run.id } })).status,
      ),
    );
    return prisma.discoveryRun.findUniqueOrThrow({ where: { id: run.id } });
  }

  async function importCsv() {
    const titles = [
      'Head of Customer Support',
      'VP of Sales',
      'Support Team Lead',
      'Sales Manager',
    ];
    const first = ['Ana', 'Ben', 'Cara', 'Dev', 'Eli', 'Fay', 'Gus', 'Hana', 'Ivo', 'Jade'];
    const last = ['Lee', 'Moss', 'Nash', 'Ortiz', 'Park', 'Quinn', 'Ruiz', 'Shaw', 'Tran', 'Vega'];
    const rows: string[] = ['Email,First name,Last name,Title,Company,Website,Country'];
    for (let i = 0; i < 300; i++) {
      const d = `importco-${String((i % 30) + 1).padStart(2, '0')}.test`;
      const f = first[i % 10]!;
      const l = last[Math.floor(i / 10) % 10]!;
      rows.push(
        `${f.toLowerCase()}.${l.toLowerCase()}${i}@${d},${f},${l},${titles[i % 4]},Importco ${(i % 30) + 1},${d},US`,
      );
    }
    // Planted rows that must never be admitted.
    for (let i = 1; i <= 4; i++) {
      rows.push(
        `blocked${i}@importco-01.test,Blo,Cked${i},VP of Sales,Importco 1,importco-01.test,US`,
      );
      rows.push(
        `p${i}@suppressed-import.test,Sup,Pressed${i},VP of Sales,Supp Co,suppressed-import.test,US`,
      );
      rows.push(
        `x${i}@saltmarsh-media.test,Ex,Cluded${i},VP of Sales,Saltmarsh Media,saltmarsh-media.test,US`,
      );
    }
    const csv = `${rows.join('\r\n')}\r\n`;
    const id = uuidv7();
    const key = fileKey(workspaceId, 'imports', id);
    const stored = await files.put(key, readableOf(csv));
    const columns = ['Email', 'First name', 'Last name', 'Title', 'Company', 'Website', 'Country'];
    await prisma.importBatch.create({
      data: {
        id,
        workspaceId,
        fileName: 'partner-list.csv',
        fileStorageKey: key,
        fileSha256: stored.sha256,
        fileSizeBytes: stored.size,
        status: 'MAPPING',
        encoding: 'utf-8',
        columns,
        columnMapping: {
          Email: 'email',
          'First name': 'firstName',
          'Last name': 'lastName',
          Title: 'title',
          Company: 'companyName',
          Website: 'companyWebsite',
          Country: 'country',
        },
        rowCount: rows.length - 1,
        icpId,
      },
    });
    const source = await prisma.dataSource.create({
      data: {
        workspaceId,
        type: 'CSV_IMPORT',
        provider: 'csv_import',
        importBatchId: id,
        lawfulBasis: 'LEGITIMATE_INTEREST',
        retrievedAt: new Date(),
      },
    });
    await prisma.importBatch.update({
      where: { id },
      data: {
        status: 'QUEUED',
        dataSourceId: source.id,
        lawfulBasis: 'LEGITIMATE_INTEREST',
        sourceDescription: 'Design partner CRM export of B2B prospects',
        attestedByUserId: uuidv7(),
        attestedAt: new Date(),
      },
    });
    await app
      .get(ImportJobs)
      .enqueue({ workspaceId, importId: id, actorUserId: null, requestId: 'gate2' });
    await until('import', async () =>
      ['COMPLETED', 'FAILED'].includes(
        (await prisma.importBatch.findUniqueOrThrow({ where: { id } })).status,
      ),
    );
    return prisma.importBatch.findUniqueOrThrow({ where: { id } });
  }

  it('produces at least 200 verified, scored leads; nothing suppressed or excluded admitted or charged', async () => {
    const negative: string[] = [];
    let watching = true;
    const watcher = (async () => {
      while (watching) {
        const grants = await prisma.creditGrant.findMany({ where: { workspaceId } });
        for (const g of grants) if (g.remainingMillicredits < 0n) negative.push(g.id);
        await sleep(200);
      }
    })();

    const run = await discover();
    expect(run.status).toBe('COMPLETED');
    const batch = await importCsv();
    expect(batch.status).toBe('COMPLETED');
    expect(batch.rowsSuppressed).toBeGreaterThanOrEqual(8);

    // Admission emitted discovery.finished / import.finished: auto-verify marks and verifies,
    // verification results enqueue scoring. The sweep is idempotent (marks only unmarked rows).
    await app.get(VerificationService).autoSweep(workspaceId, null);
    await until(
      'verification',
      async () =>
        (await prisma.contact.count({
          where: { workspaceId, verificationRequestedAt: { not: null } },
        })) === 0,
      300,
    );
    await app.get(ScoringJobs).enqueue({ workspaceId, actorUserId: null, requestId: 'gate2' });
    await until(
      'scoring',
      async () =>
        (await prisma.lead.count({
          where: { workspaceId, OR: [{ scoreRequestedAt: { not: null } }, { scoredAt: null }] },
        })) === 0,
      300,
    );
    watching = false;
    await watcher;

    // ---- Criterion 1: at least 200 verified, scored leads from the active ICP.
    const leads = await prisma.lead.findMany({
      where: { workspaceId, icpId },
      select: { score: true, tier: true, contact: { select: { emailStatus: true } } },
    });
    const verifiedScored = leads.filter(
      (l) => l.score !== null && l.contact.emailStatus === 'VALID',
    );
    expect(verifiedScored.length).toBeGreaterThanOrEqual(200);
    expect(leads.every((l) => l.score !== null && l.tier !== null)).toBe(true);

    // ---- Criterion 2: nothing suppressed or excluded is admitted or charged.
    const contacts = await prisma.contact.findMany({
      where: { workspaceId },
      select: { id: true, email: true, company: { select: { domain: true, status: true } } },
    });
    const domains = (email: string | null) => email?.split('@')[1] ?? '';
    for (const banned of [
      'orbital-payments.test',
      'suppressed-import.test',
      'saltmarsh-media.test',
      'competitor.example',
    ]) {
      expect(
        contacts.filter((c) => domains(c.email) === banned || c.company?.domain === banned),
      ).toEqual([]);
    }
    expect(contacts.filter((c) => c.email?.startsWith('blocked'))).toEqual([]);
    const suppressed = await app.get(SuppressionChecker).check(workspaceId, {
      emails: contacts.flatMap((c) => (c.email ? [c.email] : [])),
    });
    // Only addresses the verifier itself suppressed (INVALID / DISPOSABLE, ADR-0051) may match.
    const invalid = new Set(
      (
        await prisma.contact.findMany({
          where: { workspaceId, emailStatus: { in: ['INVALID', 'DISPOSABLE'] } },
          select: { email: true },
        })
      ).map((c) => c.email),
    );
    for (const email of suppressed.emails)
      expect(invalid.has(email), `${email} admitted although suppressed`).toBe(true);

    // ---- Criterion 3: provenance for every stored field of every contact.
    const missing = await prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*)::bigint AS n FROM contacts c
      CROSS JOIN LATERAL (VALUES ('email', c.email), ('firstName', c.first_name),
        ('lastName', c.last_name), ('title', c.title), ('country', c.country)) AS f(field, v)
      WHERE c.workspace_id = ${workspaceId}::uuid AND f.v IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM field_provenance fp
                        WHERE fp.contact_id = c.id AND fp.field = f.field)`;
    expect(Number(missing[0]!.n)).toBe(0);
    expect(contacts.length).toBeGreaterThanOrEqual(200);

    // ---- Criterion 4: never negative; verification charged exactly 1 credit per definite result.
    expect(negative).toEqual([]);
    const ledger = await prisma.usageLedger.findMany({ where: { workspaceId } });
    expect(ledger.filter((l) => l.status === 'RESERVED')).toEqual([]);
    expect(new Set(ledger.map((l) => l.action))).toEqual(new Set(['VERIFICATION']));
    const settled = ledger.filter((l) => l.status === 'SETTLED');
    const definite = await prisma.contact.count({
      where: {
        workspaceId,
        emailStatus: { in: ['VALID', 'INVALID', 'CATCH_ALL', 'DISPOSABLE', 'ROLE'] },
      },
    });
    const charged = settled.reduce((n, l) => n + l.quantity, 0n);
    expect(charged).toBe(BigInt(definite) * 1000n);
    const grant = await prisma.creditGrant.findFirstOrThrow({ where: { workspaceId } });
    expect(grant.grantedMillicredits - grant.remainingMillicredits).toBe(charged);

    // eslint-disable-next-line no-console -- evidence line quoted in docs/reviews/GATE-2.md
    console.info(
      `gate2 rehearsal: discovery new ${run.resultsNew}, suppressed ${run.resultsSuppressed}, excluded ${run.resultsExcluded}; ` +
        `import imported ${batch.rowsImported}, suppressed ${batch.rowsSuppressed}, skipped ${batch.rowsSkipped}; ` +
        `contacts ${contacts.length}, leads ${leads.length}, verified+scored ${verifiedScored.length}, ` +
        `tiers ${JSON.stringify(Object.fromEntries(['A', 'B', 'C', 'D'].map((t) => [t, leads.filter((l) => l.tier === t).length])))}, ` +
        `credits charged ${Number(charged) / 1000} for ${definite} definite results`,
    );
  }, 900_000);
});
