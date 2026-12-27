// MBX-01, MBX-03 (ADR-0054): pure OAuth mailbox rules.
import { describe, expect, it } from 'vitest';
import {
  missingScopes,
  needsRefresh,
  oauthErrorCode,
  oauthFailure,
  onGmailAllowlist,
  redirectErrorResult,
} from './oauth.js';

describe('missingScopes', () => {
  it('accepts Microsoft scopes with or without the Graph prefix, in any case', () => {
    expect(
      missingScopes('MICROSOFT', [
        'https://graph.microsoft.com/Mail.Send',
        'https://graph.microsoft.com/Mail.Read',
        'User.Read',
      ]),
    ).toEqual([]);
    expect(missingScopes('MICROSOFT', ['mail.send', 'MAIL.READ'])).toEqual([]);
    expect(missingScopes('MICROSOFT', ['Mail.Read', 'User.Read'])).toEqual(['mail.send']);
  });

  it('finds an unticked Gmail send scope (granular consent)', () => {
    expect(
      missingScopes('GOOGLE', [
        'https://www.googleapis.com/auth/gmail.send',
        'https://www.googleapis.com/auth/gmail.readonly',
      ]),
    ).toEqual([]);
    expect(missingScopes('GOOGLE', ['https://www.googleapis.com/auth/gmail.readonly'])).toEqual([
      'https://www.googleapis.com/auth/gmail.send',
    ]);
  });
});

describe('redirectErrorResult', () => {
  it('recognises admin consent, denial and other failures', () => {
    expect(redirectErrorResult('access_denied', 'AADSTS65001: not consented')).toBe(
      'ADMIN_CONSENT_REQUIRED',
    );
    expect(redirectErrorResult('access_denied', 'AADSTS90094: admin approval needed')).toBe(
      'ADMIN_CONSENT_REQUIRED',
    );
    expect(redirectErrorResult('consent_required', null)).toBe('ADMIN_CONSENT_REQUIRED');
    expect(redirectErrorResult('access_denied', null)).toBe('CONSENT_DENIED');
    expect(redirectErrorResult('server_error', null)).toBe('OAUTH_FAILED');
  });
});

describe('oauthErrorCode and oauthFailure', () => {
  it('maps wrapper failures to mailbox errors', () => {
    expect(oauthErrorCode('AUTH')).toBe('AUTH_FAILED');
    expect(oauthErrorCode('NOT_CONNECTED')).toBe('AUTH_FAILED');
    expect(oauthErrorCode('RATE_LIMITED')).toBe('PROVIDER_BUSY');
    expect(oauthErrorCode('TIMEOUT')).toBe('TIMEOUT');
    expect(oauthErrorCode('UNAVAILABLE')).toBe('HOST_UNREACHABLE');
    expect(oauthErrorCode('CIRCUIT_OPEN')).toBe('HOST_UNREACHABLE');
    expect(oauthErrorCode('INVALID_RESPONSE')).toBe('UNKNOWN');
  });

  it('points OAuth failures at reconnecting, not at a password', () => {
    const failure = oauthFailure('oauth', 'AUTH_FAILED');
    expect(failure).toMatchObject({ field: 'account', server: 'oauth', code: 'AUTH_FAILED' });
    expect(failure.message).toMatch(/Reconnect/);
    expect(failure.message).not.toMatch(/password/i);
  });
});

describe('onGmailAllowlist (MBX-03 AC1)', () => {
  it('allows everyone when no list is set, else only listed addresses', () => {
    expect(onGmailAllowlist([], 'any@x.test')).toBe(true);
    expect(onGmailAllowlist(['sam@gmail.com'], 'Sam@Gmail.com ')).toBe(true);
    expect(onGmailAllowlist(['sam@gmail.com'], 'other@gmail.com')).toBe(false);
    expect(onGmailAllowlist(['sam@gmail.com'], null)).toBe(false);
  });
});

describe('needsRefresh', () => {
  const now = new Date('2026-12-06T10:00:00Z');
  it('refreshes within two minutes of expiry or without a known expiry', () => {
    expect(needsRefresh(null, now)).toBe(true);
    expect(needsRefresh(new Date('2026-12-06T10:01:00Z'), now)).toBe(true);
    expect(needsRefresh(new Date('2026-12-06T10:30:00Z'), now)).toBe(false);
  });
});
