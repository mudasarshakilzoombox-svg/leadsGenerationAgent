import { FixtureTransport } from '../../fixture-transport.js';
import { PROVIDER_DEFINITIONS } from '../../provider-registry.js';
import { fakeOAuthCredential, fakeOAuthVars } from '../oauth/fake-oauth.js';

const API_ERRORS = {
  unauthorized: 'api.unauthorized',
  'rate-limited': 'api.rate-limited',
  unavailable: 'api.unavailable',
} as const;

/** Inbox history pages tests reach through the stored cursor. */
const HISTORY_PICKS: Readonly<Record<string, string>> = {
  '777000': 'history.one',
  '404000': 'history.expired',
};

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
        // The resync after an expired historyId lists the inbox (ADR-0063).
        pick: ({ url }) =>
          url.searchParams.get('q')?.startsWith('in:inbox') ? 'inbox-list.one' : undefined,
      },
      // Inbox sync (ADR-0063): tests pick a page through the stored historyId.
      {
        method: 'GET',
        path: '/gmail/v1/users/me/history',
        fixtures: { ok: 'history.empty', ...API_ERRORS },
        pick: ({ url }) => HISTORY_PICKS[url.searchParams.get('startHistoryId') ?? ''],
      },
      {
        method: 'GET',
        path: '/gmail/v1/users/me/messages/{id}',
        pathPattern: /^\/gmail\/v1\/users\/me\/messages\/[A-Za-z0-9_-]+$/,
        fixtures: { ok: 'message-raw.ok', ...API_ERRORS },
      },
    ],
    (headers, _url, form) => fakeOAuthCredential(headers, form),
    dir,
  );
}
