import { describe, expect, it } from 'vitest';
import { ProviderError } from '../../provider-error.js';
import { ProviderHttp } from '../../provider-http.js';
import { providerCatalog, PROVIDER_DEFINITIONS } from '../../provider-registry.js';
import { scenarioForCredential } from '../../fixture-transport.js';
import { hunterAdapter } from './hunter.adapter.js';
import { createHunterFake } from './hunter.fake.js';

function httpFor(secret: string) {
  const fake = createHunterFake();
  const http = new ProviderHttp(fake, {
    provider: 'hunter',
    baseUrl: PROVIDER_DEFINITIONS.hunter.baseUrl,
    timeoutMs: 1_000,
    authHeaders: hunterAdapter.authHeaders(secret),
    errorMessage: (b) => hunterAdapter.errorMessage(b),
    secrets: [secret],
  });
  return { fake, http };
}

async function failure(promise: Promise<unknown>): Promise<ProviderError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ProviderError);
  return error as ProviderError;
}

describe('Hunter adapter against recorded fixtures', () => {
  it('tests a working key without reading personal data', async () => {
    const { fake, http } = httpFor('fake_ok_1234abcd');
    await expect(hunterAdapter.testCredentials(http)).resolves.toEqual({ plan: 'Free' });
    expect(fake.calls).toEqual([
      { method: 'GET', host: 'api.hunter.io', path: '/v2/account', scenario: 'ok' },
    ]);
  });

  it('turns a rejected key into AUTH with the provider message', async () => {
    const { http } = httpFor('fake_invalid_9999');
    const error = await failure(hunterAdapter.testCredentials(http));
    expect(error.kind).toBe('AUTH');
    expect(error.httpStatus).toBe(401);
    expect(error.providerMessage).toBe('No user found for the API key supplied');
  });

  it('carries Retry-After on a 429 and classifies outages', async () => {
    const limited = await failure(
      hunterAdapter.testCredentials(httpFor('fake_ratelimited_1').http),
    );
    expect(limited.kind).toBe('RATE_LIMITED');
    expect(limited.retryAfterSeconds).toBe(1);
    const down = await failure(hunterAdapter.testCredentials(httpFor('fake_down_1').http));
    expect(down.kind).toBe('UNAVAILABLE');
  });

  it('sends the key in a header, never in the URL', () => {
    expect(hunterAdapter.authHeaders('secret-key')).toEqual({ 'x-api-key': 'secret-key' });
  });

  it('reads error text defensively', () => {
    expect(hunterAdapter.errorMessage({ errors: [{ id: 'x', details: 'Nope' }] })).toBe('Nope');
    expect(hunterAdapter.errorMessage({ errors: [{ id: 'only_id' }] })).toBe('only_id');
    expect(hunterAdapter.errorMessage('<html>')).toBeNull();
    expect(hunterAdapter.errorMessage(null)).toBeNull();
  });
});

describe('fake scenarios and catalog', () => {
  it('picks the scenario from the key prefix', () => {
    expect(scenarioForCredential('fake_invalid_x')).toBe('unauthorized');
    expect(scenarioForCredential('FAKE_DOWN_x')).toBe('unavailable');
    expect(scenarioForCredential('fake_ratelimited_x')).toBe('rate-limited');
    expect(scenarioForCredential('anything-else')).toBe('ok');
    expect(scenarioForCredential(undefined)).toBe('ok');
  });

  it('offers every data provider in fake mode, and only checked adapters in real mode', () => {
    expect(providerCatalog('fake').map((p) => p.key)).toEqual(['hunter', 'apollo']);
    // Hunter passed `provider:check hunter`; Apollo waits on Apollo's written OK (ADR-0056).
    expect(providerCatalog('real').map((p) => p.key)).toEqual(['hunter']);
    expect(providerCatalog('fake')[0]).not.toHaveProperty('hosts');
  });
});
