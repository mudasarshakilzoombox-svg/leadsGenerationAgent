import { FixtureTransport } from '../../fixture-transport.js';
import { PROVIDER_DEFINITIONS } from '../../provider-registry.js';
import { fakeOAuthCredential, fakeOAuthVars } from '../oauth/fake-oauth.js';

const API_ERRORS = {
  unauthorized: 'api.unauthorized',
  'rate-limited': 'api.rate-limited',
  unavailable: 'api.unavailable',
} as const;

/** Inbox delta pages tests reach through the stored delta token. */
const DELTA_PICKS: Readonly<Record<string, string>> = { one: 'delta.one', gone: 'delta.gone' };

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
      // Sends are accepted; the sent-items lookup finds nothing, so a crashed fake send is
      // recorded as unconfirmed (owner decision 2026-12-09, ADR-0060).
      { method: 'POST', path: '/v1.0/me/sendMail', fixtures: { ok: 'send.ok', ...API_ERRORS } },
      {
        method: 'GET',
        path: '/v1.0/me/mailFolders/sentitems/messages',
        fixtures: { ok: 'sent-search.empty', ...API_ERRORS },
      },
      // Inbox sync (ADR-0063): tests pick a page through the stored delta token.
      {
        method: 'GET',
        path: '/v1.0/me/mailFolders/inbox/messages/delta',
        fixtures: { ok: 'delta.empty', ...API_ERRORS },
        pick: ({ url }) => DELTA_PICKS[url.searchParams.get('$deltatoken') ?? ''],
      },
      {
        method: 'GET',
        path: '/v1.0/me/messages/{id}/$value',
        pathPattern: /^\/v1\.0\/me\/messages\/[^/]+\/\$value$/,
        fixtures: { ok: 'message-mime.ok', ...API_ERRORS },
      },
    ],
    (headers, _url, form) => fakeOAuthCredential(headers, form),
    dir,
  );
}
