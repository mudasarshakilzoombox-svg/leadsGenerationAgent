import { FixtureTransport } from '../../fixture-transport.js';
import { PROVIDER_DEFINITIONS } from '../../provider-registry.js';

/** Fake Hunter: recorded-shape fixtures for the account endpoint (credential test). */
export function createHunterFake(dir?: string): FixtureTransport {
  return new FixtureTransport(
    'hunter',
    PROVIDER_DEFINITIONS.hunter.hosts,
    [
      {
        method: 'GET',
        path: '/v2/account',
        fixtures: {
          ok: 'account.ok',
          unauthorized: 'account.unauthorized',
          'rate-limited': 'account.rate-limited',
          unavailable: 'account.unavailable',
        },
      },
    ],
    (headers) => headers['x-api-key'],
    dir,
  );
}
