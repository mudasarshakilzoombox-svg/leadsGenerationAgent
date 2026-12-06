import { describe, expect, it } from 'vitest';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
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

  it('asks for a key when the server has no platform key or no real adapter', async () => {
    // Real mode: Hunter's adapter is not marked real yet, so no fallback even with a key.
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
