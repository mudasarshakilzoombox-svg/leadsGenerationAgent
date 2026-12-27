// Gate 2 load test (ROADMAP Phase 2 exit: "the credit ledger never goes negative under concurrent
// load, and charges match the PRD cost table exactly"; docs/reviews/GATE-2.md). Hundreds of
// concurrent reserve → settle / partial settle / release flows with replayed idempotency keys,
// across several grants and two workspaces, while a sampler checks the balance invariants.
import { randomUUID } from 'node:crypto';
import type { PinoLogger } from 'nestjs-pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { AuditService } from '../../src/modules/audit/audit.service.js';
import { CreditsService } from '../../src/modules/billing/index.js';
import { CREDIT_COSTS_MILLI, type CreditAction } from '../../src/platform/billing/plans.js';
import { syncCatalogs } from '../../src/platform/catalog-sync.js';
import { asPrismaService, createTestPrisma } from './fixtures.js';

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  setContext: vi.fn(),
} as unknown as PinoLogger;
const DAY = 86_400_000;

/** PRD §8.4 in credits, written out independently of the code table it checks. */
const PRD_8_4: Record<CreditAction, number> = {
  VERIFICATION: 1,
  AI_DRAFT: 1,
  AI_REPLY: 1,
  RESEARCH: 2,
  WEBSITE_ANALYSIS: 20,
  ICP_GENERATION: 5,
  SCORE_ADJUST: 0.2,
  DISCOVERY_CONTACT: 1,
  EMAIL_FINDER: 1,
  COMPANY_ENRICHMENT: 1,
};

let prisma: PrismaClient;
let credits: CreditsService;
const workspaces: string[] = [];

beforeAll(async () => {
  prisma = createTestPrisma();
  await syncCatalogs(prisma);
  credits = new CreditsService(
    asPrismaService(prisma),
    new AuditService(asPrismaService(prisma)),
    logger,
  );
});

afterAll(async () => {
  await prisma.workspace.deleteMany({ where: { id: { in: workspaces } } });
  await prisma.$disconnect();
});

/** Small deterministic PRNG (mulberry32) so a failure replays the same schedule. */
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function workspace(): Promise<string> {
  const ws = await prisma.workspace.create({
    data: {
      name: 'Ledger load',
      slug: `ledger-load-${randomUUID().slice(0, 8)}`,
      planKey: 'trial',
      status: 'ACTIVE',
    },
  });
  workspaces.push(ws.id);
  for (const [source, amount, days] of [
    ['TRIAL', 20, 5],
    ['PLAN', 100, 30],
    ['PACK', 50, 365],
  ] as const) {
    const milli = BigInt(amount * 1000);
    await prisma.creditGrant.create({
      data: {
        workspaceId: ws.id,
        source,
        grantedMillicredits: milli,
        remainingMillicredits: milli,
        expiresAt: new Date(Date.now() + days * DAY),
      },
    });
  }
  return ws.id;
}

type Outcome = 'settle' | 'partial' | 'release';
interface Op {
  key: string;
  action: CreditAction;
  quantity: number;
  outcome: Outcome;
}

/** 300 operations; about a quarter reuse an earlier key (a retried job). */
function schedule(ws: string, seed: number): Op[] {
  const random = rng(seed);
  const actions: CreditAction[] = [
    'VERIFICATION',
    'RESEARCH',
    'ICP_GENERATION',
    'WEBSITE_ANALYSIS',
  ];
  const ops: Op[] = [];
  for (let i = 0; i < 300; i++) {
    if (i > 10 && random() < 0.25) {
      ops.push({ ...ops[Math.floor(random() * ops.length)]! });
      continue;
    }
    const action = actions[Math.floor(random() * actions.length)]!;
    const r = random();
    ops.push({
      key: `load-${ws}-${i}`,
      action,
      quantity: action === 'VERIFICATION' ? 1 + Math.floor(random() * 5) : 1,
      outcome: r < 0.6 ? 'settle' : r < 0.75 ? 'partial' : 'release',
    });
  }
  return ops;
}

/**
 * Runs the flows with `parallel` in flight at once in this workspace. Each in-flight call holds a
 * pool connection while it waits for the workspace's advisory lock, so an unbounded burst of
 * hundreds per workspace starves the pool ("Unable to start a transaction") — it fails closed,
 * never overspends. Production runs a handful per workspace (one job per queue, Fairness lease).
 */
async function run(ws: string, ops: Op[], parallel = 16) {
  const results: Array<{ op: Op; res: Awaited<ReturnType<CreditsService['reserve']>> }> = [];
  let next = 0;
  const lane = async () => {
    while (next < ops.length) {
      const op = ops[next++]!;
      const res = await credits.reserve({
        workspaceId: ws,
        action: op.action,
        quantity: op.quantity,
        idempotencyKey: op.key,
      });
      results.push({ op, res });
      if (!res.ok) continue;
      if (op.outcome === 'release') await credits.release(ws, res.reservationId);
      else
        await credits.settle(
          ws,
          res.reservationId,
          op.outcome === 'partial' ? { actualMillicredits: res.millicredits / 2n } : {},
        );
    }
  };
  await Promise.all(Array.from({ length: parallel }, lane));
  return results;
}

describe('credit ledger under concurrent load (Gate 2)', () => {
  it('the code cost table is the PRD §8.4 table', () => {
    for (const [action, credits] of Object.entries(PRD_8_4)) {
      expect(CREDIT_COSTS_MILLI[action as CreditAction], action).toBe(credits * 1000);
    }
    expect(Object.keys(CREDIT_COSTS_MILLI).sort()).toEqual(Object.keys(PRD_8_4).sort());
  });

  it('600 flows, 16 at a time per workspace in two workspaces: never negative, exact charges, no double charge', async () => {
    const [a, b] = [await workspace(), await workspace()];
    const violations: string[] = [];
    let sampling = true;
    const sampler = (async () => {
      let samples = 0;
      while (sampling) {
        for (const ws of [a, b]) {
          const grants = await prisma.creditGrant.findMany({ where: { workspaceId: ws } });
          for (const g of grants)
            if (g.remainingMillicredits < 0n || g.remainingMillicredits > g.grantedMillicredits)
              violations.push(`grant ${g.id} remaining ${g.remainingMillicredits}`);
          const balance = await credits.balance(ws);
          if (balance.availableMillicredits < 0n)
            violations.push(`available ${balance.availableMillicredits}`);
        }
        samples += 1;
      }
      return samples;
    })();

    const started = Date.now();
    const [resultsA, resultsB] = await Promise.all([
      run(a, schedule(a, 1)),
      run(b, schedule(b, 2)),
    ]);
    sampling = false;
    const samples = await sampler;
    const elapsed = Date.now() - started;

    expect(violations).toEqual([]);
    expect(samples).toBeGreaterThan(1);

    for (const [ws, results] of [
      [a, resultsA],
      [b, resultsB],
    ] as const) {
      const ledger = await prisma.usageLedger.findMany({ where: { workspaceId: ws } });
      const grants = await prisma.creditGrant.findMany({ where: { workspaceId: ws } });

      // One ledger row per distinct key: replays never create a second charge.
      const keys = new Set(results.map((r) => r.op.key));
      const accepted = new Set(results.filter((r) => r.res.ok).map((r) => r.op.key));
      expect(ledger).toHaveLength(accepted.size);
      expect(accepted.size).toBeLessThanOrEqual(keys.size);
      // Every replay of a key that got a reservation got the same reservation.
      const idsByKey = new Map<string, Set<string>>();
      for (const r of results)
        if (r.res.ok)
          idsByKey.set(r.op.key, (idsByKey.get(r.op.key) ?? new Set()).add(r.res.reservationId));
      for (const ids of idsByKey.values()) expect(ids.size).toBe(1);

      // Nothing is left held, and every row is charged exactly at the PRD price.
      expect(ledger.filter((l) => l.status === 'RESERVED')).toEqual([]);
      for (const row of ledger) {
        const op = results.find((r) => r.op.key === row.idempotencyKey)!.op;
        const price = BigInt(PRD_8_4[op.action] * 1000) * BigInt(op.quantity);
        if (row.status === 'SETTLED') {
          // The first flow under a key decides the outcome; replays only find it.
          expect([price, price / 2n]).toContain(row.quantity);
          expect(row.shortfallMillicredits).toBe(0n);
        } else {
          expect(row.status).toBe('RELEASED');
        }
      }

      // The grants paid exactly what the ledger settled, and never went below zero.
      const settled = ledger
        .filter((l) => l.status === 'SETTLED')
        .reduce((n, l) => n + l.quantity, 0n);
      const debited = grants.reduce(
        (n, g) => n + (g.grantedMillicredits - g.remainingMillicredits),
        0n,
      );
      expect(debited).toBe(settled);
      for (const g of grants) expect(g.remainingMillicredits >= 0n).toBe(true);
      const debits = ledger.flatMap(
        (l) => (l.grantDebits as Array<{ millicredits: string }> | null) ?? [],
      );
      expect(debits.reduce((n, d) => n + BigInt(d.millicredits), 0n)).toBe(settled);
      // Load really hit the limit: some reservations were refused for lack of credits.
      expect(results.some((r) => !r.res.ok && r.res.reason === 'INSUFFICIENT')).toBe(true);
    }
    // Spend order: the soonest-expiring grant (trial) is used up before the pack.
    const grantsA = await prisma.creditGrant.findMany({ where: { workspaceId: a } });
    const trial = grantsA.find((g) => g.source === 'TRIAL')!;
    const pack = grantsA.find((g) => g.source === 'PACK')!;
    if (pack.remainingMillicredits < pack.grantedMillicredits)
      expect(trial.remainingMillicredits).toBe(0n);

    // eslint-disable-next-line no-console -- evidence line quoted in docs/reviews/GATE-2.md
    console.info(`credit load: 600 flows in ${elapsed} ms, ${samples} invariant samples`);
  }, 180_000);
});
