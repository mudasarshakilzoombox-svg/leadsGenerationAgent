import { createHash, randomBytes } from 'node:crypto';

// Self-describing fake OAuth codes and tokens (INTEGRATIONS_MODE=fake only, ADR-0054). The fake
// consent page issues a code that carries the chosen address, the fixture token answer copies it
// into the access and refresh tokens, and the fake Graph and Gmail answers read it back. Nothing
// is kept in a store, so the api (connect) and the worker (refresh) agree without sharing state.
//
//   fake_<scenario>[_nosend]_<kind>.<hex address>.<nonce>
//
// The scenario prefix drives every fixture route like any fake key: `fake_ok`, `fake_invalid`
// (→ `invalid_grant` or 401), `fake_ratelimited` (429), `fake_down` (503). `_nosend` grants every
// scope except sending (SCOPE_MISSING).

export type FakeOAuthScenario = 'ok' | 'invalid' | 'ratelimited' | 'down';
export type FakeOAuthKind = 'code' | 'at' | 'rt';

const FORMAT = /^fake_[a-z_]+\.([0-9a-f]{2,512})\.[0-9a-z]+$/;

export function fakeOAuthToken(
  kind: FakeOAuthKind,
  address: string,
  options: { scenario?: FakeOAuthScenario; noSend?: boolean } = {},
): string {
  const prefix = `fake_${options.scenario ?? 'ok'}${options.noSend ? '_nosend' : ''}_${kind}`;
  const hex = Buffer.from(address.trim().toLowerCase(), 'utf8').toString('hex');
  const nonce = BigInt(`0x${randomBytes(8).toString('hex')}`).toString(36);
  return `${prefix}.${hex}.${nonce}`;
}

/** The address a fake code or token stands for, or null for anything else. */
export function fakeOAuthAddress(credential: string): string | null {
  const match = FORMAT.exec(credential.toLowerCase());
  if (!match) return null;
  return Buffer.from(match[1]!, 'hex').toString('utf8');
}

/** Template values for the fake fixture answers. */
export function fakeOAuthVars(credential: string): Record<string, string> {
  const address = fakeOAuthAddress(credential) ?? 'mailbox@fake-oauth.example';
  const hash = createHash('sha256').update(address).digest('hex');
  return {
    address,
    acct: Buffer.from(address, 'utf8').toString('hex'),
    // A Graph-style user id (a GUID), stable per address.
    account_id: `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`,
    nonce: BigInt(`0x${randomBytes(8).toString('hex')}`).toString(36),
  };
}

/** The bearer token of a request, or the code / refresh token / revoked token of a form. */
export function fakeOAuthCredential(
  headers: Readonly<Record<string, string>>,
  form: Readonly<Record<string, string>>,
): string | undefined {
  const bearer = /^Bearer (.+)$/.exec(headers.authorization ?? '')?.[1];
  return bearer ?? form.code ?? form.refresh_token ?? form.token;
}
