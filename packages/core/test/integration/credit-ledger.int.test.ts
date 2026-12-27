// Credit ledger (P2.2, ADR-0018, ADR-0046) against real PostgreSQL: concurrent reservations never
// overspend, replays never double charge, spend order across grants, shortfall on expiry, status
// gating, and the stale-reservation and trial-grant reconcilers.
import { randomUUID } from 'node:crypto';
import type { PinoLogger } from 'nestjs-pino';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { AuditService } from '../../src/modules/audit/audit.service.js';
import {
  CreditReservationsStaleReconciler,
  CreditTrialGrantMissingReconciler,
  CreditsService,
} from '../../src/modules/billing/index.js';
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

async function workspace(
  status: 'TRIALING' | 'ACTIVE' | 'READ_ONLY' = 'ACTIVE',
  trialEndsAt: Date | null = null,
): Promise<string> {
  const ws = await prisma.workspace.create({
    data: {
      name: 'Ledger IT',
      slug: `ledger-it-${randomUUID().slice(0, 8)}`,
      planKey: 'trial',
      status,
      trialEndsAt,
    },
  });
  workspaces.push(ws.id);
  return ws.id;
}

async function grant(
  workspaceId: string,
  source: 'TRIAL' | 'PLAN' | 'PACK' | 'ADJUSTMENT',
  credits: number,
  expiresInDays: number,
) {
  const milli = BigInt(credits * 1000);
  return prisma.creditGrant.create({
    data: {
      workspaceId,
      source,
      grantedMillicredits: milli,
      remainingMillicredits: milli,
      expiresAt: new Date(Date.now() + expiresInDays * DAY),
    },
  });
}

const remaining = async (workspaceId: string) =>
  (await prisma.creditGrant.findMany({ where: { workspaceId } })).reduce(
    (n, g) => n + g.remainingMillicredits,
    0n,
  );

describe('credit ledger against real PostgreSQL', () => {
  it('50 parallel 1-credit reservations against 10 credits: exactly 10 succeed, never negative', async () => {
    const ws = await workspace();
    await grant(ws, 'PLAN', 10, 30);
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        credits.reserve({
          workspaceId: ws,
          action: 'VERIFICATION',
          idempotencyKey: `c50-${ws}-${i}`,
        }),
      ),
    );
    const ok = results.filter((r) => r.ok);
    expect(ok).toHaveLength(10);
    expect(results.filter((r) => !r.ok && r.reason === 'INSUFFICIENT')).toHaveLength(40);

    // Settle all of them in parallel: the balance lands exactly on zero.
    await Promise.all(
      ok.map((r) => (r.ok ? credits.settle(ws, r.reservationId) : Promise.resolve())),
    );
    expect(await remaining(ws)).toBe(0n);
    const settled = await prisma.usageLedger.findMany({
      where: { workspaceId: ws, status: 'SETTLED' },
    });
    expect(settled).toHaveLength(10);
    expect(settled.reduce((n, r) => n + r.quantity, 0n)).toBe(10_000n);
    expect((await credits.balance(ws)).level).toBe('empty');
  });

  it('20 parallel replays of one idempotency key create one reservation and one charge', async () => {
    const ws = await workspace();
    await grant(ws, 'PLAN', 100, 30);
    const key = `replay-${ws}`;
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        credits.reserve({ workspaceId: ws, action: 'RESEARCH', idempotencyKey: key }),
      ),
    );
    const ids = new Set(results.map((r) => (r.ok ? r.reservationId : 'refused')));
    expect(ids.size).toBe(1);
    const id = [...ids][0]!;
    await credits.settle(ws, id);
    await credits.settle(ws, id); // a retried settle is a no-op
    // Ids from the pre-ledger stub (ADR-0041) are unknown: settle and release do nothing.
    await credits.settle(ws, 'stub_website-analysis_x');
    await credits.release(ws, 'stub_website-analysis_x');
    expect(await remaining(ws)).toBe(98_000n);
    expect(await prisma.usageLedger.count({ where: { workspaceId: ws } })).toBe(1);
  });

  it('a released reservation is not charged; the same key can reserve again; settle after release is a no-op', async () => {
    const ws = await workspace();
    await grant(ws, 'PLAN', 30, 30);
    const key = `release-${ws}`;
    const first = await credits.reserve({
      workspaceId: ws,
      action: 'WEBSITE_ANALYSIS',
      idempotencyKey: key,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect((await credits.balance(ws)).availableMillicredits).toBe(10_000n);
    await credits.release(ws, first.reservationId, 'FAILED');
    await credits.settle(ws, first.reservationId);
    expect(await remaining(ws)).toBe(30_000n);
    expect(
      await prisma.usageLedger.findUnique({ where: { id: first.reservationId } }),
    ).toMatchObject({ status: 'RELEASED', releaseReason: 'FAILED' });

    const again = await credits.reserve({
      workspaceId: ws,
      action: 'WEBSITE_ANALYSIS',
      idempotencyKey: key,
    });
    expect(again).toMatchObject({ ok: true, reservationId: first.reservationId, replayed: false });
    await credits.settle(ws, first.reservationId);
    await credits.release(ws, first.reservationId); // never refunds a settled charge
    expect(await remaining(ws)).toBe(10_000n);
  });

  it('settles in spend order: trial and plan first (soonest expiry), then packs', async () => {
    const ws = await workspace();
    const pack = await grant(ws, 'PACK', 50, 300);
    const plan = await grant(ws, 'PLAN', 3, 20);
    const trial = await grant(ws, 'TRIAL', 2, 5);
    const r = await credits.reserve({
      workspaceId: ws,
      action: 'VERIFICATION',
      quantity: 7,
      idempotencyKey: `order-${ws}`,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    await credits.settle(ws, r.reservationId);
    const byId = Object.fromEntries(
      (await prisma.creditGrant.findMany({ where: { workspaceId: ws } })).map((g) => [
        g.id,
        g.remainingMillicredits,
      ]),
    );
    expect(byId).toEqual({ [trial.id]: 0n, [plan.id]: 0n, [pack.id]: 48_000n });
    const row = await prisma.usageLedger.findUniqueOrThrow({ where: { id: r.reservationId } });
    expect(row.grantDebits).toEqual([
      { grantId: trial.id, millicredits: '2000' },
      { grantId: plan.id, millicredits: '3000' },
      { grantId: pack.id, millicredits: '2000' },
    ]);
  });

  it('settles less than reserved when the work used less', async () => {
    const ws = await workspace();
    await grant(ws, 'PLAN', 10, 30);
    const r = await credits.reserve({
      workspaceId: ws,
      action: 'VERIFICATION',
      quantity: 5,
      idempotencyKey: `partial-${ws}`,
    });
    if (!r.ok) throw new Error('expected a reservation');
    await credits.settle(ws, r.reservationId, { actualMillicredits: 3_000n });
    expect(await remaining(ws)).toBe(7_000n);
    await expect(
      credits.settle(
        ws,
        (
          (await credits.reserve({
            workspaceId: ws,
            action: 'AI_DRAFT',
            idempotencyKey: `over-${ws}`,
          })) as { reservationId: string }
        ).reservationId,
        { actualMillicredits: 2_000n },
      ),
    ).rejects.toThrow();
  });

  it('records a shortfall when the only grant expired between reserve and settle', async () => {
    const ws = await workspace();
    const g = await grant(ws, 'PLAN', 5, 30);
    const r = await credits.reserve({
      workspaceId: ws,
      action: 'AI_DRAFT',
      idempotencyKey: `short-${ws}`,
    });
    if (!r.ok) throw new Error('expected a reservation');
    await prisma.creditGrant.update({
      where: { id: g.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await credits.settle(ws, r.reservationId);
    expect(
      await prisma.usageLedger.findUniqueOrThrow({ where: { id: r.reservationId } }),
    ).toMatchObject({
      status: 'SETTLED',
      shortfallMillicredits: 1_000n,
    });
    expect(
      (await prisma.creditGrant.findUniqueOrThrow({ where: { id: g.id } })).remainingMillicredits,
    ).toBe(5_000n);
  });

  it('refuses spending in a read-only workspace and counts open reservations as used', async () => {
    const readOnly = await workspace('READ_ONLY');
    await grant(readOnly, 'PLAN', 100, 30);
    expect(
      await credits.reserve({
        workspaceId: readOnly,
        action: 'AI_DRAFT',
        idempotencyKey: `ro-${readOnly}`,
      }),
    ).toMatchObject({ ok: false, reason: 'SPENDING_BLOCKED' });

    const ws = await workspace();
    await grant(ws, 'PLAN', 25, 30);
    await credits.reserve({
      workspaceId: ws,
      action: 'WEBSITE_ANALYSIS',
      idempotencyKey: `held-${ws}`,
    });
    const balance = await credits.balance(ws);
    expect(balance).toMatchObject({
      availableMillicredits: 5_000n,
      reservedMillicredits: 20_000n,
      grantedMillicredits: 25_000n,
      level: 'low',
      usedPercent: 80,
    });
    expect(
      await credits.reserve({
        workspaceId: ws,
        action: 'ICP_GENERATION',
        quantity: 2,
        idempotencyKey: `more-${ws}`,
      }),
    ).toMatchObject({
      ok: false,
      reason: 'INSUFFICIENT',
      requiredMillicredits: 10_000n,
      availableMillicredits: 5_000n,
    });
  });

  it('lists history newest first with a cursor, scoped to the workspace', async () => {
    const ws = await workspace();
    const other = await workspace();
    await grant(ws, 'PLAN', 10, 30);
    await grant(other, 'PLAN', 10, 30);
    for (let i = 0; i < 3; i++)
      await credits.reserve({
        workspaceId: ws,
        action: 'AI_REPLY',
        idempotencyKey: `hist-${ws}-${i}`,
      });
    await credits.reserve({
      workspaceId: other,
      action: 'AI_REPLY',
      idempotencyKey: `hist-${other}`,
    });
    const page1 = await credits.history(ws, { limit: 2 });
    expect(page1.entries).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await credits.history(ws, { limit: 2, cursor: page1.nextCursor! });
    expect(page2).toMatchObject({ nextCursor: null });
    expect(page2.entries).toHaveLength(1);
    const all = [...page1.entries, ...page2.entries].map((e) => e.id);
    expect(all).toEqual([...all].sort().reverse());
  });

  it('the stale reconciler releases reservations held for more than an hour (crash between reserve and settle)', async () => {
    const ws = await workspace();
    await grant(ws, 'PLAN', 10, 30);
    const stale = await credits.reserve({
      workspaceId: ws,
      action: 'AI_DRAFT',
      idempotencyKey: `stale-${ws}`,
    });
    const fresh = await credits.reserve({
      workspaceId: ws,
      action: 'AI_DRAFT',
      idempotencyKey: `fresh-${ws}`,
    });
    if (!stale.ok || !fresh.ok) throw new Error('expected reservations');
    await prisma.$executeRaw`UPDATE usage_ledger SET created_at = now() - interval '2 hours', updated_at = now() - interval '2 hours' WHERE id = ${stale.reservationId}::uuid`;
    await new CreditReservationsStaleReconciler(asPrismaService(prisma), credits).run();
    const rows = await prisma.usageLedger.findMany({ where: { workspaceId: ws } });
    expect(Object.fromEntries(rows.map((r) => [r.id, [r.status, r.releaseReason]]))).toEqual({
      [stale.reservationId]: ['RELEASED', 'RECONCILER_TIMEOUT'],
      [fresh.reservationId]: ['RESERVED', null],
    });
    // The late settle of the released row charges nothing.
    await credits.settle(ws, stale.reservationId);
    expect(await remaining(ws)).toBe(10_000n);
  });

  it('the trial-grant reconciler gives a trialing workspace its 150 credits once, with an audit entry', async () => {
    const trialEnds = new Date(Date.now() + 10 * DAY);
    const ws = await workspace('TRIALING', trialEnds);
    const reconciler = new CreditTrialGrantMissingReconciler(
      asPrismaService(prisma),
      credits,
      logger,
    );
    await reconciler.run();
    await reconciler.run();
    const grants = await prisma.creditGrant.findMany({ where: { workspaceId: ws } });
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      source: 'TRIAL',
      grantedMillicredits: 150_000n,
      remainingMillicredits: 150_000n,
      expiresAt: trialEnds,
    });
    expect(
      await prisma.auditLog.count({ where: { workspaceId: ws, action: 'credits.granted' } }),
    ).toBe(1);
  });
});
