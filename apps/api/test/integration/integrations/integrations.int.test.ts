/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD DISC-01 (BYOK keys, P2.1, ADR-0044): add, test, rotate and revoke a provider key against
// the fake Hunter, and choose the default among Hunter and Apollo keys (ADR-0056). Keys are write-only (never in any response, log-shaped audit row or job),
// stored encrypted with AAD, audited, role-gated and invisible across tenants.
import { randomBytes } from 'node:crypto';
import { CredentialVault, SharedCircuitBreaker } from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness, STRONG_PASSWORD, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let workspaceId: string;
let outsiderWorkspaceId: string;
let vault: CredentialVault;

/** Every key sent in this file; none may ever come back in a response. */
const sentKeys: string[] = [];
const responses: string[] = [];

const ws = (path = '') => `/workspaces/${workspaceId}${path}`;
const idem = () => ({ 'Idempotency-Key': `int-${randomBytes(8).toString('hex')}` });
function apiKey(prefix = 'fake_ok'): string {
  const k = `${prefix}_${randomBytes(12).toString('hex')}`;
  sentKeys.push(k);
  return k;
}
function seen<T extends { text?: string }>(res: T): T {
  if (res.text) responses.push(res.text);
  return res;
}
async function makeStale(user: TestUser) {
  await h.prisma.session.updateMany({
    where: { userId: user.id },
    data: { reauthenticatedAt: null },
  });
  await h.flushSessionCache();
}

beforeAll(async () => {
  h = await Harness.create({ INTEGRATIONS_MODE: 'fake' });
  vault = h.app.get(CredentialVault);
  await h.app.get(SharedCircuitBreaker).reset('hunter');
  await h.app.get(SharedCircuitBreaker).reset('apollo');
  owner = await h.verifiedUser('int-owner');
  workspaceId = await h.createWorkspace(owner.client, 'Integrations Co');
  await h.allowSeats(workspaceId, 10);
  admin = await h.addMember(owner.client, workspaceId, 'ADMIN', 'int-admin');
  member = await h.addMember(owner.client, workspaceId, 'MEMBER', 'int-member');
  reader = await h.addMember(owner.client, workspaceId, 'READ_ONLY', 'int-reader');
  outsider = await h.verifiedUser('int-outsider');
  outsiderWorkspaceId = await h.createWorkspace(outsider.client, 'Outsider Co');
});

afterAll(async () => {
  await h?.app.get(SharedCircuitBreaker).reset('hunter');
  await h?.close();
});

describe('connect a provider key (DISC-01 AC1)', () => {
  let connectionId: string;
  let key: string;

  it('lists Hunter and Apollo in the catalog for this environment', async () => {
    const res = seen(await reader.client.get(ws('/integrations')));
    expect(res.status).toBe(200);
    expect(res.body.catalog).toEqual([
      expect.objectContaining({ key: 'hunter', name: 'Hunter', category: 'DATA' }),
      expect.objectContaining({ key: 'apollo', name: 'Apollo', category: 'DATA' }),
    ]);
    expect(res.body.providers).toEqual([]);
  });

  it('rejects a key the provider refuses, with its message on the field, and stores nothing', async () => {
    const res = seen(
      await owner.client.post(
        ws('/integrations'),
        { provider: 'hunter', apiKey: apiKey('fake_invalid') },
        idem(),
      ),
    );
    expect(res.status).toBe(422);
    expect(res.body.errors).toEqual([
      expect.objectContaining({
        pointer: '/apiKey',
        message: 'No user found for the API key supplied',
      }),
    ]);
    expect(await h.prisma.providerConnection.count({ where: { workspaceId } })).toBe(0);
    // The failed test is still metered and attributable.
    const call = await h.prisma.providerCall.findFirst({
      where: { workspaceId, status: 'AUTH_FAILED' },
    });
    expect(call).toMatchObject({
      provider: 'hunter',
      operation: 'account.test',
      actorUserId: owner.id,
    });
  });

  it('reports an unreachable provider as 502 and stores nothing', async () => {
    const res = seen(
      await owner.client.post(
        ws('/integrations'),
        { provider: 'hunter', apiKey: apiKey('fake_down') },
        idem(),
      ),
    );
    expect(res.status).toBe(502);
    expect(res.body.code).toBe('PROVIDER_ERROR');
    expect(await h.prisma.providerConnection.count({ where: { workspaceId } })).toBe(0);
    await h.app.get(SharedCircuitBreaker).reset('hunter');
  });

  it('validates input and requires an Idempotency-Key', async () => {
    const spaced = await owner.client.post(
      ws('/integrations'),
      { provider: 'hunter', apiKey: 'has spaces in it' },
      idem(),
    );
    expect(spaced.status).toBe(400);
    const unknown = await owner.client.post(
      ws('/integrations'),
      { provider: 'zoominfo', apiKey: 'abcdefghijkl' },
      idem(),
    );
    expect(unknown.status).toBe(400);
    const noKey = await owner.client.post(ws('/integrations'), {
      provider: 'hunter',
      apiKey: 'abcdefghijkl',
    });
    expect(noKey.status).toBe(400);
  });

  it('tests the key, stores it encrypted and returns only the last 4 characters', async () => {
    key = apiKey();
    const res = seen(
      await owner.client.post(ws('/integrations'), { provider: 'hunter', apiKey: key }, idem()),
    );
    expect(res.status).toBe(201);
    connectionId = res.body.id;
    expect(res.body).toMatchObject({
      provider: 'hunter',
      category: 'DATA',
      status: 'ACTIVE',
      secretHint: key.slice(-4),
      lastErrorMessage: null,
    });
    expect(res.body.lastTestedAt).not.toBeNull();

    const row = await h.prisma.providerConnection.findUniqueOrThrow({
      where: { id: connectionId },
    });
    expect(Buffer.from(row.credentialsEncrypted!).toString('utf8')).not.toContain(key);
    expect(row.keyVersion).toBe(1);
    expect(vault.open(workspaceId, connectionId, row.credentialsEncrypted!)).toBe(key);
    // AAD binds the ciphertext to this workspace and row.
    expect(() =>
      vault.open(outsiderWorkspaceId, connectionId, row.credentialsEncrypted!),
    ).toThrow();

    const audit = await h.prisma.auditLog.findFirstOrThrow({
      where: { workspaceId, action: 'integration.connected', targetId: connectionId },
    });
    expect(audit.actorUserId).toBe(owner.id);
    expect(JSON.stringify(audit)).not.toContain(key);

    const list = seen(await member.client.get(ws('/integrations')));
    expect(list.body.providers).toEqual([
      expect.objectContaining({ id: connectionId, secretHint: key.slice(-4), status: 'ACTIVE' }),
    ]);
  });

  it('allows one active key per data provider', async () => {
    const res = seen(
      await admin.client.post(
        ws('/integrations'),
        { provider: 'hunter', apiKey: apiKey() },
        idem(),
      ),
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CONFLICT');
  });

  it('tests the stored key and records the result', async () => {
    const res = seen(await admin.client.post(ws(`/integrations/${connectionId}/test`)));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: true,
      outcome: 'OK',
      message: 'Connected to Hunter (Free plan).',
      connection: { id: connectionId, status: 'ACTIVE' },
    });
    const call = await h.prisma.providerCall.findFirstOrThrow({
      where: { providerConnectionId: connectionId, operation: 'account.test' },
      orderBy: { createdAt: 'desc' },
    });
    expect(call).toMatchObject({
      status: 'SUCCESS',
      actorUserId: admin.id,
      entityType: 'provider_connection',
      entityId: connectionId,
    });
    expect(
      await h.prisma.auditLog.count({
        where: { workspaceId, action: 'integration.tested', targetId: connectionId },
      }),
    ).toBe(1);
  });

  it('shows Error with the provider message when the stored key stops working (AC2)', async () => {
    // The customer revoked the key at Hunter: the stored key is now rejected.
    const dead = apiKey('fake_invalid');
    const sealed = vault.seal(workspaceId, connectionId, dead);
    await h.prisma.providerConnection.update({
      where: { id: connectionId },
      data: { credentialsEncrypted: sealed.bytes },
    });
    const res = seen(await owner.client.post(ws(`/integrations/${connectionId}/test`)));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: false,
      outcome: 'AUTH_FAILED',
      message: 'No user found for the API key supplied',
      connection: {
        status: 'ERROR',
        lastErrorCode: 'PROVIDER_AUTH',
        lastErrorMessage: 'No user found for the API key supplied',
      },
    });
    const list = seen(await reader.client.get(ws('/integrations')));
    expect(list.body.providers[0]).toMatchObject({ status: 'ERROR' });
  });

  it('rotates the key only after a recent password confirmation and a passing test', async () => {
    await makeStale(owner);
    const stale = seen(
      await owner.client.put(
        ws(`/integrations/${connectionId}/credentials`),
        { apiKey: apiKey() },
        idem(),
      ),
    );
    expect(stale.status).toBe(403);
    expect(stale.body.code).toBe('REAUTH_REQUIRED');
    await owner.client.post('/auth/reauthenticate', { password: STRONG_PASSWORD });

    const before = await h.prisma.providerConnection.findUniqueOrThrow({
      where: { id: connectionId },
    });
    const rejected = seen(
      await owner.client.put(
        ws(`/integrations/${connectionId}/credentials`),
        { apiKey: apiKey('fake_invalid') },
        idem(),
      ),
    );
    expect(rejected.status).toBe(422);
    const unchanged = await h.prisma.providerConnection.findUniqueOrThrow({
      where: { id: connectionId },
    });
    expect(Buffer.from(unchanged.credentialsEncrypted!)).toEqual(
      Buffer.from(before.credentialsEncrypted!),
    );

    key = apiKey();
    const res = seen(
      await owner.client.put(
        ws(`/integrations/${connectionId}/credentials`),
        { apiKey: key },
        idem(),
      ),
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: connectionId,
      status: 'ACTIVE',
      secretHint: key.slice(-4),
      lastErrorCode: null,
      lastErrorMessage: null,
    });
    const row = await h.prisma.providerConnection.findUniqueOrThrow({
      where: { id: connectionId },
    });
    expect(vault.open(workspaceId, connectionId, row.credentialsEncrypted!)).toBe(key);
    const audit = await h.prisma.auditLog.findFirstOrThrow({
      where: { workspaceId, action: 'integration.rotated', targetId: connectionId },
    });
    expect(JSON.stringify(audit)).not.toContain(key);
  });

  it('applies the role matrix: only Owners and Admins manage keys; everyone can read', async () => {
    for (const user of [member, reader]) {
      const calls = [
        user.client.post(ws('/integrations'), { provider: 'hunter', apiKey: apiKey() }, idem()),
        user.client.post(ws(`/integrations/${connectionId}/test`)),
        user.client.put(
          ws(`/integrations/${connectionId}/credentials`),
          { apiKey: apiKey() },
          idem(),
        ),
        user.client.post(ws(`/integrations/${connectionId}/revoke`)),
      ];
      for (const res of await Promise.all(calls)) {
        seen(res);
        expect(res.status).toBe(403);
      }
      expect((await user.client.get(ws('/integrations'))).status).toBe(200);
    }
    // Admins can rotate (after re-auth) as well as test.
    await admin.client.post('/auth/reauthenticate', { password: STRONG_PASSWORD });
    key = apiKey();
    const rotated = seen(
      await admin.client.put(
        ws(`/integrations/${connectionId}/credentials`),
        { apiKey: key },
        idem(),
      ),
    );
    expect(rotated.status).toBe(200);
  });

  it('returns 404 across tenants, on both paths', async () => {
    const victim = [
      outsider.client.get(ws('/integrations')),
      outsider.client.post(ws('/integrations'), { provider: 'hunter', apiKey: apiKey() }, idem()),
      outsider.client.post(ws(`/integrations/${connectionId}/test`)),
      outsider.client.put(
        ws(`/integrations/${connectionId}/credentials`),
        { apiKey: apiKey() },
        idem(),
      ),
      outsider.client.post(ws(`/integrations/${connectionId}/revoke`)),
    ];
    for (const res of await Promise.all(victim)) {
      seen(res);
      expect(res.status).toBe(404);
    }
    await outsider.client.post('/auth/reauthenticate', { password: STRONG_PASSWORD });
    const own = `/workspaces/${outsiderWorkspaceId}/integrations/${connectionId}`;
    const ownPath = [
      outsider.client.post(`${own}/test`),
      outsider.client.put(`${own}/credentials`, { apiKey: apiKey() }, idem()),
      outsider.client.post(`${own}/revoke`),
    ];
    for (const res of await Promise.all(ownPath)) {
      seen(res);
      expect(res.status).toBe(404);
    }
    const row = await h.prisma.providerConnection.findUniqueOrThrow({
      where: { id: connectionId },
    });
    expect(row.revokedAt).toBeNull();
  });

  it('revokes and destroys the stored key; revoking again is a no-op', async () => {
    const res = await owner.client.post(ws(`/integrations/${connectionId}/revoke`));
    expect(res.status).toBe(204);
    const row = await h.prisma.providerConnection.findUniqueOrThrow({
      where: { id: connectionId },
    });
    expect(row).toMatchObject({
      status: 'REVOKED',
      credentialsEncrypted: null,
      keyVersion: null,
      secretHint: key.slice(-4),
    });
    expect(row.revokedAt).not.toBeNull();
    expect((await owner.client.post(ws(`/integrations/${connectionId}/revoke`))).status).toBe(204);
    expect(
      await h.prisma.auditLog.count({
        where: { workspaceId, action: 'integration.revoked', targetId: connectionId },
      }),
    ).toBe(1);
    const list = seen(await owner.client.get(ws('/integrations')));
    expect(list.body.providers).toEqual([]);
    expect((await owner.client.post(ws(`/integrations/${connectionId}/test`))).status).toBe(404);

    // A new key can be connected after a revoke.
    const again = seen(
      await owner.client.post(
        ws('/integrations'),
        { provider: 'hunter', apiKey: apiKey() },
        idem(),
      ),
    );
    expect(again.status).toBe(201);
  });

  it('makes a data provider key the default (ADR-0056)', async () => {
    const hunterId = (await owner.client.get(ws('/integrations'))).body.providers[0].id as string;
    const added = seen(
      await admin.client.post(
        ws('/integrations'),
        { provider: 'apollo', apiKey: apiKey() },
        idem(),
      ),
    );
    expect(added.status).toBe(201);
    const apolloId = added.body.id as string;
    // Until one is marked, the oldest key is the default.
    expect(added.body.isDefault).toBe(false);
    let list = seen(await reader.client.get(ws('/integrations')));
    expect(
      list.body.providers.map((p: { id: string; isDefault: boolean }) => [p.id, p.isDefault]),
    ).toEqual([
      [hunterId, true],
      [apolloId, false],
    ]);
    let source = seen(await member.client.get(ws('/integrations/data-source')));
    expect(source.body).toMatchObject({ source: 'BYOK', provider: 'hunter' });

    // Members and Read-only users cannot choose; other workspaces see nothing.
    for (const user of [member, reader]) {
      expect((await user.client.post(ws(`/integrations/${apolloId}/default`))).status).toBe(403);
    }
    expect((await outsider.client.post(ws(`/integrations/${apolloId}/default`))).status).toBe(404);
    expect(
      (
        await outsider.client.post(
          `/workspaces/${outsiderWorkspaceId}/integrations/${apolloId}/default`,
        )
      ).status,
    ).toBe(404);

    const made = seen(await owner.client.post(ws(`/integrations/${apolloId}/default`)));
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({ id: apolloId, provider: 'apollo', isDefault: true });
    list = seen(await reader.client.get(ws('/integrations')));
    expect(
      list.body.providers.map((p: { id: string; isDefault: boolean }) => [p.id, p.isDefault]),
    ).toEqual([
      [hunterId, false],
      [apolloId, true],
    ]);
    source = seen(await member.client.get(ws('/integrations/data-source')));
    expect(source.body).toMatchObject({
      source: 'BYOK',
      provider: 'apollo',
      providerName: 'Apollo',
    });
    // Marking it again changes nothing and is not audited twice.
    expect((await admin.client.post(ws(`/integrations/${apolloId}/default`))).status).toBe(200);
    const audits = await h.prisma.auditLog.findMany({
      where: { workspaceId, action: 'integration.default_set' },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorUserId: owner.id, targetId: apolloId });

    // Switching back clears the previous mark (at most one marked default).
    expect((await admin.client.post(ws(`/integrations/${hunterId}/default`))).status).toBe(200);
    expect(
      await h.prisma.providerConnection.count({ where: { workspaceId, isDefault: true } }),
    ).toBe(1);
    expect((await owner.client.post(ws(`/integrations/${apolloId}/default`))).status).toBe(200);

    // Revoking the default makes the remaining key the default.
    expect((await owner.client.post(ws(`/integrations/${apolloId}/revoke`))).status).toBe(204);
    source = seen(await member.client.get(ws('/integrations/data-source')));
    expect(source.body).toMatchObject({ source: 'BYOK', provider: 'hunter' });
    list = seen(await reader.client.get(ws('/integrations')));
    expect(list.body.providers).toEqual([
      expect.objectContaining({ id: hunterId, isDefault: true }),
    ]);
    // A revoked key cannot become the default.
    expect((await owner.client.post(ws(`/integrations/${apolloId}/default`))).status).toBe(404);
  });

  it('refuses to make a non-data connection the default', async () => {
    const mailbox = await h.prisma.providerConnection.create({
      data: { workspaceId, provider: 'smtp', category: 'MAILBOX', ownerUserId: owner.id },
    });
    const res = seen(await owner.client.post(ws(`/integrations/${mailbox.id}/default`)));
    expect(res.status).toBe(422);
    expect(res.body.reason).toBe('NOT_A_DATA_PROVIDER');
    await h.prisma.providerConnection.delete({ where: { id: mailbox.id } });
  });

  it('never returned a key in any response', () => {
    expect(responses.length).toBeGreaterThan(10);
    for (const text of responses) {
      for (const k of sentKeys) expect(text).not.toContain(k);
      expect(text).not.toMatch(/credentialsEncrypted|credentials_encrypted|keyVersion/);
    }
  });
});
