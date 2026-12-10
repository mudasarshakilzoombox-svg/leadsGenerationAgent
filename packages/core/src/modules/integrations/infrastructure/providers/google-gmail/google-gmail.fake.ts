import { FixtureTransport } from '../../fixture-transport.js';
import { PROVIDER_DEFINITIONS } from '../../provider-registry.js';
import { fakeOAuthCredential, fakeOAuthVars } from '../oauth/fake-oauth.js';

const API_ERRORS = {
  unauthorized: 'api.unauthorized',
  'rate-limited': 'api.rate-limited',
  unavailable: 'api.unavailable',
} as const;

const TOKEN_ERRORS = {
  unauthorized: 'token.invalid-grant',
  'rate-limited': 'token.rate-limited',
  unavailable: 'token.unavailable',
} as const;

/**
 * Fake Google OAuth and Gmail API (ADR-0054), driven like the Microsoft fake by the
 * self-describing fake codes and tokens. Refreshes keep the refresh token, as Google does.
 */
export function createGoogleGmailFake(dir?: string): FixtureTransport {
  const vars = ({ credential }: { credential: string }) => fakeOAuthVars(credential);
  return new FixtureTransport(
    'google_gmail',
    PROVIDER_DEFINITIONS.google_gmail.hosts,
    [
      {
        method: 'POST',
        path: '/token',
        fixtures: { ok: 'token.ok', ...TOKEN_ERRORS },
        pick: ({ credential, form }) =>
          credential.includes('_nosend')
            ? 'token.no-send'
            : form.grant_type === 'refresh_token'
              ? 'token.refresh'
              : undefined,
        vars,
      },
      { method: 'POST', path: '/revoke', fixtures: { ok: 'revoke.ok', ...TOKEN_ERRORS } },
      {
        method: 'GET',
        path: '/gmail/v1/users/me/profile',
        fixtures: { ok: 'profile.ok', ...API_ERRORS },
        vars,
      },
      {
        method: 'GET',
        path: '/gmail/v1/users/me/labels/INBOX',
        fixtures: { ok: 'inbox.ok', ...API_ERRORS },
      },
      {
        method: 'POST',
        path: '/gmail/v1/users/me/messages/send',
        fixtures: { ok: 'send.ok', ...API_ERRORS },
      },
      {
        method: 'GET',
        path: '/gmail/v1/users/me/messages',
        fixtures: { ok: 'sent-search.empty', ...API_ERRORS },
      },
    ],
    (headers, _url, form) => fakeOAuthCredential(headers, form),
    dir,
  );
}
