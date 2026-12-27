import { MAILBOX_OAUTH_SCOPES, type MailboxProviderKey } from '@lga/contracts';
import { GOOGLE_AUTHORIZE_URL } from '../google-gmail/google-gmail.adapter.js';
import { MICROSOFT_AUTHORIZE_URL } from '../microsoft-graph/microsoft-graph.adapter.js';

export interface MailboxAuthorizeParams {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  /** Pre-selects the account on reconnect. */
  loginHint?: string | null | undefined;
}

/**
 * The provider consent page for a mailbox (ADR-0054): authorization code + PKCE S256 + state,
 * least-privilege scopes, and a refresh token (Microsoft: `offline_access`; Google: offline
 * access with a forced consent screen, so a reconnect always returns a new refresh token).
 */
export function mailboxAuthorizeUrl(
  provider: MailboxProviderKey,
  params: MailboxAuthorizeParams,
): URL {
  const microsoft = provider === 'microsoft_graph';
  const url = new URL(microsoft ? MICROSOFT_AUTHORIZE_URL : GOOGLE_AUTHORIZE_URL);
  const q = url.searchParams;
  q.set('client_id', params.clientId);
  q.set('response_type', 'code');
  q.set('redirect_uri', params.redirectUri);
  q.set('scope', MAILBOX_OAUTH_SCOPES[microsoft ? 'microsoft' : 'google'].join(' '));
  q.set('state', params.state);
  q.set('code_challenge', params.codeChallenge);
  q.set('code_challenge_method', 'S256');
  if (microsoft) {
    q.set('response_mode', 'query');
    q.set('prompt', 'select_account');
  } else {
    q.set('access_type', 'offline');
    q.set('prompt', 'consent');
    q.set('include_granted_scopes', 'false');
  }
  if (params.loginHint) q.set('login_hint', params.loginHint);
  return url;
}
