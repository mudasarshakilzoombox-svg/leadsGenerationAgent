import { createHash } from 'node:crypto';
import { FixtureTransport } from '../../fixture-transport.js';
import { PROVIDER_DEFINITIONS } from '../../provider-registry.js';

const ERRORS = {
  unauthorized: 'verify.unauthorized',
  'rate-limited': 'verify.rate-limited',
  unavailable: 'verify.unavailable',
} as const;

/** Shared inboxes (ENR-02 AC3: excluded from enrollment by default). */
const ROLE_LOCAL_PARTS = new Set([
  'admin',
  'billing',
  'careers',
  'contact',
  'hello',
  'help',
  'hr',
  'info',
  'jobs',
  'marketing',
  'office',
  'press',
  'sales',
  'support',
  'team',
]);

/**
 * The fake verifier's answer for an address: explicit test prefixes first, then a stable spread
 * from the address hash so dev data shows every badge (about 76% valid, 10% catch-all, 8%
 * invalid, 6% unknown).
 */
export function fakeVerificationStem(email: string): string {
  const address = email.toLowerCase();
  const at = address.lastIndexOf('@');
  const local = at > 0 ? address.slice(0, at) : address;
  const domain = at > 0 ? address.slice(at + 1) : '';
  if (local.startsWith('mverror')) return 'verify.error';
  if (ROLE_LOCAL_PARTS.has(local)) return 'verify.role';
  if (domain.endsWith('disposable.example') || domain === 'mailinator.com') {
    return 'verify.disposable';
  }
  if (local.startsWith('invalid') || domain.startsWith('invalid-')) return 'verify.invalid';
  if (local.startsWith('catchall') || domain.startsWith('catchall-')) return 'verify.catch-all';
  if (local.startsWith('unknown')) return 'verify.unknown';
  if (local.startsWith('valid')) return 'verify.ok';
  const bucket = createHash('sha256').update(address).digest().readUInt16BE(0) % 100;
  if (bucket < 76) return 'verify.ok';
  if (bucket < 86) return 'verify.catch-all';
  if (bucket < 94) return 'verify.invalid';
  return 'verify.unknown';
}

/**
 * Fake MillionVerifier (ADR-0050). Key scenarios as for every fake (`fake_invalid_`,
 * `fake_ratelimited_`, `fake_down_`), plus `fake_nocredits_` (the platform account is empty).
 * Addresses pick the answer (see fakeVerificationStem): `mverror…@` → check failed, role inboxes,
 * `…@*disposable.example`, `invalid…@`, `catchall…@`, `unknown…@`, `valid…@`.
 */
export function createMillionVerifierFake(dir?: string): FixtureTransport {
  return new FixtureTransport(
    'millionverifier',
    PROVIDER_DEFINITIONS.millionverifier.hosts,
    [
      {
        method: 'GET',
        path: '/api/v3/credits',
        fixtures: { ok: 'credits.ok', ...ERRORS },
      },
      {
        method: 'GET',
        path: '/api/v3/',
        fixtures: { ok: 'verify.ok', ...ERRORS },
        pick: ({ url, credential }) => {
          if (credential.startsWith('fake_nocredits')) return 'verify.no-credits';
          return fakeVerificationStem(url.searchParams.get('email') ?? '');
        },
      },
    ],
    (_headers, url) => url.searchParams.get('api') ?? undefined,
    dir,
  );
}
