/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD BIL-03 (credit ledger, P2.2, ADR-0046): a new workspace gets its 150 trial credits in the
// creation transaction (audited); the balance shows held credits and the notice level; history
// pages with a signed cursor; every role can read; other workspaces get a 404.
import { CreditsService } from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let workspaceId: string;
let outsiderWorkspaceId: string;

const ws = (path = '') => `/workspaces/${workspaceId}${path}`;

beforeAll(async () => {
  h = await Harness.create({ INTEGRATIONS_MODE: 'fake' });
  owner = await h.verifiedUser('credits-owner');
  workspaceId = await h.createWorkspace(owner.client, 'Credits Co');
  await h.allowSeats(workspaceId, 10);
  admin = await h.addMember(owner.client, workspaceId, 'ADMIN', 'credits-admin');
  member = await h.addMember(owner.client, workspaceId, 'MEMBER', 'credits-member');
  reader = await h.addMember(owner.client, workspaceId, 'READ_ONLY', 'credits-reader');
  outsider = await h.verifiedUser('credits-outsider');
  outsiderWorkspaceId = await h.createWorkspace(outsider.client, 'Outsider Credits Co');
});

afterAll(async () => {
  await h?.close();
});

describe('trial credits and balance (BIL-03, PRD §8.2)', () => {
  it('grants 150 trial credits, expiring at trial end, when the workspace is created (audited)', async () => {
    const grants = await h.prisma.creditGrant.findMany({ where: { workspaceId } });
    const workspace = await h.prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    expect(grants).toEqual([
      expect.objectContaining({
        source: 'TRIAL',
        grantedMillicredits: 150_000n,
        remainingMillicredits: 150_000n,
        expiresAt: workspace.trialEndsAt,
      }),
    ]);
    const audit = await h.prisma.auditLog.findFirst({
      where: { workspaceId, action: 'credits.granted' },
    });
    expect(audit).toMatchObject({
      actorUserId: owner.id,
      targetId: grants[0]!.id,
      metadata: { source: 'TRIAL', millicredits: 150_000 },
    });
  });

  it('shows the balance to every role, with held credits and the notice level', async () => {
    for (const user of [owner, admin, member, reader]) {
      const res = await user.client.get(ws('/billing/credits'));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        available: 150,
        reserved: 0,
        granted: 150,
        usedPercent: 0,
        level: 'ok',
        grants: [expect.objectContaining({ source: 'TRIAL', granted: 150, remaining: 150 })],
      });
    }

    const credits = h.app.get(CreditsService);
    const held = await credits.reserve({
      workspaceId,
      action: 'WEBSITE_ANALYSIS',
      quantity: 6,
      idempotencyKey: `credits-it-held-${workspaceId}`,
    });
    expect(held.ok).toBe(true);
    const low = await owner.client.get(ws('/billing/credits'));
    expect(low.body).toMatchObject({ available: 30, reserved: 120, usedPercent: 80, level: 'low' });
    if (held.ok) await credits.release(workspaceId, held.reservationId, 'CANCELLED');
  });

  it('reports the same available credits on the Billing summary', async () => {
    const res = await owner.client.get(ws('/billing'));
    expect(res.status).toBe(200);
    expect(res.body.usage.credits.remaining).toBe(150);
  });
});

describe('credit history', () => {
  it('pages newest first with a signed cursor and rejects a tampered one', async () => {
    const credits = h.app.get(CreditsService);
    for (let i = 0; i < 3; i++) {
      const r = await credits.reserve({
        workspaceId,
        action: 'AI_DRAFT',
        idempotencyKey: `credits-it-hist-${workspaceId}-${i}`,
        reference: { type: 'test', id: String(i) },
      });
      if (r.ok) await credits.settle(workspaceId, r.reservationId);
    }
    const first = await reader.client.get(ws('/billing/credits/history?limit=2'));
    expect(first.status).toBe(200);
    expect(first.body.data).toHaveLength(2);
    expect(first.body.data[0]).toMatchObject({
      action: 'AI_DRAFT',
      credits: 1,
      status: 'SETTLED',
      reference: { type: 'test', id: '2' },
    });
    expect(first.body.nextCursor).toEqual(expect.any(String));
    const second = await reader.client.get(
      ws(
        `/billing/credits/history?limit=2&cursor=${encodeURIComponent(String(first.body.nextCursor))}`,
      ),
    );
    expect(second.status).toBe(200);
    // 3 drafts + the released analysis from the balance test.
    expect(second.body.data).toHaveLength(2);
    expect(second.body.data[1]).toMatchObject({ status: 'RELEASED', releaseReason: 'CANCELLED' });
    expect(second.body.nextCursor).toBeNull();

    const tampered = await reader.client.get(ws('/billing/credits/history?cursor=abc.def'));
    expect(tampered.status).toBe(400);
  });
});

describe('tenant isolation', () => {
  it('returns 404 for another workspace on both routes', async () => {
    for (const path of ['/billing/credits', '/billing/credits/history']) {
      const res = await outsider.client.get(ws(path));
      expect(res.status).toBe(404);
      const own = await owner.client.get(`/workspaces/${outsiderWorkspaceId}${path}`);
      expect(own.status).toBe(404);
    }
  });
});
