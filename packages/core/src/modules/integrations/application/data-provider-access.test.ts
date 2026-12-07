import { describe, expect, it } from 'vitest';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import { effectiveDefaultId } from './connection-mapper.js';
import { DataProviderAccess } from './data-provider-access.js';

// ADR-0055: the workspace's own key first; ours when none is connected; never ours behind a
// broken key of theirs.

type Row = { id: string; provider: string; status: string } | null;

const db = (row: Row) =>
  ({ providerConnection: { findFirst: () => Promise.resolve(row) } }) as unknown as TenantClient;

function access(mode: 'fake' | 'real', platformKey: string | null) {
  return new DataProviderAccess({ keyFor: () => platformKey }, { INTEGRATIONS_MODE: mode });
}

const own = { id: 'conn-1', provider: 'hunter', status: 'ACTIVE' };

describe('DataProviderAccess (ADR-0055)', () => {
  it('uses the workspace’s own key when connected', async () => {
    const a = access('fake', 'fake_platform_key');
    await expect(a.resolve(db(own), 'ws', 'discovery')).resolves.toEqual({
      source: 'BYOK',
      provider: 'hunter',
      connectionId: 'conn-1',
    });
    await expect(a.info(db(own), 'ws')).resolves.toMatchObject({
      source: 'BYOK',
      status: 'ACTIVE',
      creditsPerContact: 0,
      creditsPerCompany: 0,
    });
  });

  it('falls back to our key when none is connected, with its prices', async () => {
    const a = access('fake', 'fake_platform_key');
    await expect(a.resolve(db(null), 'ws', 'enrichment')).resolves.toEqual({
      source: 'PLATFORM',
      provider: 'hunter',
    });
    await expect(a.forJob(db(null), 'ws')).resolves.toEqual({
      source: 'PLATFORM',
      provider: 'hunter',
    });
    await expect(a.info(db(null), 'ws')).resolves.toEqual({
      source: 'PLATFORM',
      provider: 'hunter',
      providerName: 'Hunter',
      status: null,
      creditsPerContact: 1,
      creditsPerCompany: 1,
    });
  });

  it('never replaces a broken key of theirs with ours', async () => {
    const a = access('fake', 'fake_platform_key');
    const broken = { ...own, status: 'ERROR' };
    await expect(a.resolve(db(broken), 'ws', 'discovery')).rejects.toMatchObject({
      extensions: { reason: 'DATA_PROVIDER_ERROR' },
    });
    await expect(a.forJob(db(broken), 'ws')).resolves.toBeNull();
    await expect(a.info(db(broken), 'ws')).resolves.toMatchObject({
      source: 'BYOK',
      status: 'ERROR',
    });
  });

  it('asks for a key when the server has no platform key or our key is not approved', async () => {
    // Real mode: Hunter's adapter is real, but our own key waits on Hunter's OK (item 13), so no
    // fallback even with a key on the server.
    for (const a of [access('real', null), access('real', 'hunter-key')]) {
      expect(a.platformAvailable()).toBe(false);
      await expect(a.resolve(db(null), 'ws', 'discovery')).rejects.toMatchObject({
        extensions: { reason: 'NO_DATA_PROVIDER' },
      });
      await expect(a.forJob(db(null), 'ws')).resolves.toBeNull();
      await expect(a.info(db(null), 'ws')).resolves.toMatchObject({ source: 'NONE' });
    }
  });
});

describe('default data provider (ADR-0056)', () => {
  it('asks for the marked default first, then the oldest live key with a stored secret', async () => {
    const calls: unknown[] = [];
    const recording = {
      providerConnection: {
        findFirst: (args: unknown) => {
          calls.push(args);
          return Promise.resolve({ id: 'conn-2', provider: 'apollo', status: 'ACTIVE' });
        },
      },
    } as unknown as TenantClient;
    const a = access('fake', 'fake_platform_key');
    await expect(a.resolve(recording, 'ws', 'discovery')).resolves.toEqual({
      source: 'BYOK',
      provider: 'apollo',
      connectionId: 'conn-2',
    });
    await expect(a.defaultConnectionId(recording, 'ws')).resolves.toBe('conn-2');
    expect(calls[0]).toMatchObject({
      where: {
        workspaceId: 'ws',
        category: 'DATA',
        revokedAt: null,
        credentialsEncrypted: { not: null },
      },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
    });
  });

  it('refuses Apollo in real mode until its adapter is approved', async () => {
    const a = access('real', 'hunter-key');
    await expect(
      a.resolve(db({ id: 'conn-2', provider: 'apollo', status: 'ACTIVE' }), 'ws', 'discovery'),
    ).rejects.toMatchObject({ extensions: { reason: 'PROVIDER_UNAVAILABLE' } });
  });

  it('flags the same effective default in connection lists', () => {
    const row = (id: string, patch: Record<string, unknown> = {}) => ({
      id,
      provider: 'hunter',
      category: 'DATA' as const,
      isDefault: false,
      revokedAt: null,
      secretHint: 'abcd',
      createdAt: new Date(`2026-12-0${id.slice(-1)}T00:00:00Z`),
      ...patch,
    });
    // Oldest live key with a secret wins until one is marked.
    expect(
      effectiveDefaultId([
        row('c3', { provider: 'apollo' }),
        row('c1', { secretHint: null }),
        row('c2'),
      ]),
    ).toBe('c2');
    expect(
      effectiveDefaultId([row('c2'), row('c3', { provider: 'apollo', isDefault: true })]),
    ).toBe('c3');
    // Other categories, revoked keys and unknown providers never count.
    expect(
      effectiveDefaultId([
        row('c1', { category: 'VERIFICATION' }),
        row('c2', { revokedAt: new Date() }),
        row('c3', { provider: 'zoominfo' }),
      ]),
    ).toBeNull();
  });
});

describe('Hunter in real mode', () => {
  it('uses the workspace’s own Hunter key (BYOK) without our fallback', async () => {
    const a = access('real', 'hunter-key');
    await expect(
      a.resolve(db({ id: 'conn-1', provider: 'hunter', status: 'ACTIVE' }), 'ws', 'discovery'),
    ).resolves.toEqual({ source: 'BYOK', provider: 'hunter', connectionId: 'conn-1' });
    await expect(
      a.info(db({ id: 'conn-1', provider: 'hunter', status: 'ACTIVE' }), 'ws'),
    ).resolves.toMatchObject({ source: 'BYOK', creditsPerContact: 0 });
  });
});
