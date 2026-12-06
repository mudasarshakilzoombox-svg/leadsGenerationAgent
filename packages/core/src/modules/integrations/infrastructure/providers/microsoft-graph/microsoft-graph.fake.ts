import { FixtureTransport } from '../../fixture-transport.js';
import { PROVIDER_DEFINITIONS } from '../../provider-registry.js';
import { fakeOAuthCredential, fakeOAuthVars } from '../oauth/fake-oauth.js';

const API_ERRORS = {
  unauthorized: 'api.unauthorized',
  'rate-limited': 'api.rate-limited',
  unavailable: 'api.unavailable',
} as const;

/**
 * Fake Microsoft identity platform and Graph (ADR-0054). Codes and tokens come from
 * `fakeOAuthToken` (the fake consent page): their prefix picks the scenario, their payload the
 * address `/me` returns. `fake_invalid…` refresh tokens get `invalid_grant`.
 */
export function createMicrosoftGraphFake(dir?: string): FixtureTransport {
  const vars = ({ credential }: { credential: string }) => fakeOAuthVars(credential);
  return new FixtureTransport(
    'microsoft_graph',
    PROVIDER_DEFINITIONS.microsoft_graph.hosts,
    [
      {
        method: 'POST',
        path: '/common/oauth2/v2.0/token',
        fixtures: {
          ok: 'token.ok',
          unauthorized: 'token.invalid-grant',
          'rate-limited': 'token.rate-limited',
          unavailable: 'token.unavailable',
        },
        pick: ({ credential }) => (credential.includes('_nosend') ? 'token.no-send' : undefined),
        vars,
      },
      { method: 'GET', path: '/v1.0/me', fixtures: { ok: 'me.ok', ...API_ERRORS }, vars },
      {
        method: 'GET',
        path: '/v1.0/me/mailFolders/inbox',
        fixtures: { ok: 'inbox.ok', ...API_ERRORS },
      },
    ],
    (headers, _url, form) => fakeOAuthCredential(headers, form),
    dir,
  );
}
