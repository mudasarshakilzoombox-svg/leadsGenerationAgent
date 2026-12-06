import {
  MAILBOX_ERROR_MESSAGES,
  type MailboxErrorCode,
  type MailboxOAuthProvider,
  type MailboxOAuthResult,
  type MailboxProviderKey,
  type MailboxTestFailure,
} from '@lga/contracts';

// Pure rules for OAuth mailboxes (PRD MBX-01, MBX-03; ADR-0054). No I/O.

export type OAuthMailProvider = 'MICROSOFT' | 'GOOGLE';

export const OAUTH_PROVIDER_OF: Record<MailboxOAuthProvider, OAuthMailProvider> = {
  microsoft: 'MICROSOFT',
  google: 'GOOGLE',
};

export const PATH_PROVIDER_OF: Record<OAuthMailProvider, MailboxOAuthProvider> = {
  MICROSOFT: 'microsoft',
  GOOGLE: 'google',
};

export const PROVIDER_KEY_OF: Record<OAuthMailProvider, MailboxProviderKey> = {
  MICROSOFT: 'microsoft_graph',
  GOOGLE: 'google_gmail',
};

export function isOAuthMailProvider(provider: string): provider is OAuthMailProvider {
  return provider === 'MICROSOFT' || provider === 'GOOGLE';
}

/** Scopes that must be granted: sending, and reading for replies and the connection test. */
const REQUIRED_SCOPES: Record<OAuthMailProvider, readonly string[]> = {
  MICROSOFT: ['mail.send', 'mail.read'],
  GOOGLE: [
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/gmail.readonly',
  ],
};

/**
 * The required scopes missing from a token answer. Microsoft reports Graph scopes with or
 * without the `https://graph.microsoft.com/` prefix and in any case; Google reports full URLs.
 * Users can untick boxes on Google's granular consent screen, so this is checked every time.
 */
export function missingScopes(provider: OAuthMailProvider, granted: readonly string[]): string[] {
  const have = new Set(
    granted.map((s) => {
      const v = s.trim().toLowerCase();
      return provider === 'MICROSOFT' ? v.replace(/^https:\/\/graph\.microsoft\.com\//, '') : v;
    }),
  );
  return REQUIRED_SCOPES[provider].filter((s) => !have.has(s));
}

/**
 * The `error` a provider put on the redirect back (RFC 6749 §4.1.2.1) → our result. Microsoft
 * signals admin consent with AADSTS65001 (consent missing), AADSTS90094 or AADSTS90095 (admin
 * approval needed), sometimes inside `access_denied`.
 */
export function redirectErrorResult(error: string, description: string | null): MailboxOAuthResult {
  const text = `${error} ${description ?? ''}`;
  if (
    /AADSTS(65001|90094|90095|900941)/.test(text) ||
    error === 'consent_required' ||
    error === 'admin_consent_required'
  ) {
    return 'ADMIN_CONSENT_REQUIRED';
  }
  if (error === 'access_denied') return 'CONSENT_DENIED';
  return 'OAUTH_FAILED';
}

/** A failed provider call (the wrapper's failure kind) → the mailbox error code. */
export function oauthErrorCode(kind: string): MailboxErrorCode {
  switch (kind) {
    case 'AUTH':
    case 'NOT_CONNECTED':
      return 'AUTH_FAILED';
    case 'RATE_LIMITED':
      return 'PROVIDER_BUSY';
    case 'TIMEOUT':
      return 'TIMEOUT';
    case 'UNAVAILABLE':
    case 'CIRCUIT_OPEN':
      return 'HOST_UNREACHABLE';
    default:
      return 'UNKNOWN';
  }
}

const OAUTH_MESSAGES: Partial<Record<MailboxErrorCode, string>> = {
  AUTH_FAILED:
    'The provider no longer accepts the saved sign-in (it was revoked or expired). Reconnect the mailbox.',
  HOST_UNREACHABLE: 'The provider could not be reached. It is checked again daily.',
  TIMEOUT: 'The provider took too long to answer. Try again shortly.',
};

/** The failure shown for an OAuth mailbox: always on `account` (reconnect through the provider). */
export function oauthFailure(server: 'oauth' | 'api', code: MailboxErrorCode): MailboxTestFailure {
  return {
    code,
    server,
    field: 'account',
    message: OAUTH_MESSAGES[code] ?? MAILBOX_ERROR_MESSAGES[code],
  };
}

/** Comma-separated allowlist → whether this address may use Gmail OAuth (MBX-03 AC1). */
export function onGmailAllowlist(allowlist: readonly string[], email: string | null): boolean {
  if (allowlist.length === 0) return true;
  return !!email && allowlist.includes(email.trim().toLowerCase());
}

/** Refresh when the access token expires within this window (or has no known expiry). */
export const TOKEN_REFRESH_MARGIN_MS = 2 * 60_000;
/** The reconciler refreshes tokens expiring within this window. */
export const TOKEN_REFRESH_AHEAD_MS = 15 * 60_000;

export function needsRefresh(expiresAt: Date | null, now: Date): boolean {
  return !expiresAt || expiresAt.getTime() - now.getTime() <= TOKEN_REFRESH_MARGIN_MS;
}
