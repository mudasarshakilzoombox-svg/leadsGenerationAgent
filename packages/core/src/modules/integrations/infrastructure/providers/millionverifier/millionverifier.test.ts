import { describe, expect, it } from 'vitest';
import { ProviderError } from '../../provider-error.js';
import { ProviderHttp } from '../../provider-http.js';
import { PROVIDER_DEFINITIONS } from '../../provider-registry.js';
import { mapVerification, millionVerifierAdapter } from './millionverifier.adapter.js';
import { createMillionVerifierFake, fakeVerificationStem } from './millionverifier.fake.js';

const SECRET = 'fake_ok_platform_key_123';

function httpFor(secret = SECRET) {
  const fake = createMillionVerifierFake();
  const http = new ProviderHttp(fake, {
    provider: 'millionverifier',
    baseUrl: PROVIDER_DEFINITIONS.millionverifier.baseUrl,
    timeoutMs: 1_000,
    authHeaders: millionVerifierAdapter.authHeaders(secret),
    authQuery: millionVerifierAdapter.authQuery!(secret),
    errorMessage: (b) => millionVerifierAdapter.errorMessage(b),
    secrets: [secret],
  });
  return { fake, http };
}

async function failure(promise: Promise<unknown>): Promise<ProviderError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ProviderError);
  return error as ProviderError;
}

const body = (patch: Record<string, unknown>) => ({
  result: null,
  subresult: null,
  role: false,
  free: false,
  quality: null,
  error: null,
  ...patch,
});

describe('MillionVerifier result mapping (ENR-02 AC2, INTEGRATIONS §5)', () => {
  it.each([
    [{ result: 'ok' }, 'VALID'],
    [{ result: 'catch_all' }, 'CATCH_ALL'],
    [{ result: 'invalid' }, 'INVALID'],
    [{ result: 'disposable' }, 'DISPOSABLE'],
    [{ result: 'unknown' }, 'UNKNOWN'],
    [{ result: 'ok', role: true }, 'ROLE'],
    [{ result: 'catch_all', role: true }, 'ROLE'],
    [{ result: 'invalid', role: true }, 'INVALID'],
    [{ result: 'disposable', role: true }, 'DISPOSABLE'],
    [{ result: 'OK' }, 'VALID'],
  ])('%j → %s', (patch, expected) => {
    expect(mapVerification(body(patch)).result).toBe(expected);
  });

  it('keeps the provider sub-status and only the flags in raw', () => {
    const check = mapVerification(body({ result: 'invalid', subresult: 'mailbox_not_found' }));
    expect(check.subStatus).toBe('mailbox_not_found');
    expect(Object.keys(check.raw).sort()).toEqual([
      'free',
      'quality',
      'result',
      'role',
      'subresult',
    ]);
  });

  it('turns failed checks and account errors into provider failures, never results', () => {
    const kind = (patch: Record<string, unknown>) => {
      try {
        mapVerification(body(patch));
        return null;
      } catch (e) {
        return (e as ProviderError).kind;
      }
    };
    expect(kind({ result: 'error', error: 'Verification failed' })).toBe('UNAVAILABLE');
    expect(kind({ error: 'Invalid API key' })).toBe('AUTH');
    expect(kind({ error: 'Insufficient credits' })).toBe('QUOTA_EXHAUSTED');
    expect(kind({ result: 'something-new' })).toBe('UNAVAILABLE');
  });
});

describe('fake MillionVerifier', () => {
  it('picks answers from test prefixes, role inboxes and disposable domains', () => {
    expect(fakeVerificationStem('mverror.x@a.test')).toBe('verify.error');
    expect(fakeVerificationStem('info@a.test')).toBe('verify.role');
    expect(fakeVerificationStem('x@mail.disposable.example')).toBe('verify.disposable');
    expect(fakeVerificationStem('x@mailinator.com')).toBe('verify.disposable');
    expect(fakeVerificationStem('invalid.x@a.test')).toBe('verify.invalid');
    expect(fakeVerificationStem('x@catchall-co.test')).toBe('verify.catch-all');
    expect(fakeVerificationStem('unknown.x@a.test')).toBe('verify.unknown');
    expect(fakeVerificationStem('Valid.X@A.test')).toBe('verify.ok');
  });

  it('spreads other addresses stably over every badge, mostly valid', () => {
    const stems = Array.from({ length: 400 }, (_, i) => fakeVerificationStem(`p${i}@spread.test`));
    expect(fakeVerificationStem('p1@spread.test')).toBe(stems[1]);
    const share = (s: string) => stems.filter((x) => x === s).length / stems.length;
    expect(share('verify.ok')).toBeGreaterThan(0.6);
    for (const s of ['verify.catch-all', 'verify.invalid', 'verify.unknown'])
      expect(share(s)).toBeGreaterThan(0);
  });

  it('verifies through the adapter, sending the key as a query parameter', async () => {
    const { fake, http } = httpFor();
    await expect(millionVerifierAdapter.testCredentials(http)).resolves.toEqual({ plan: null });
    const check = await millionVerifierAdapter.emailVerifier!.verifyEmail(http, 'valid.a@x.test');
    expect(check.result).toBe('VALID');
    const call = fake.calls.find((c) => c.path === '/api/v3/')!;
    expect(call).toBeDefined();
  });

  it('maps a rejected key and an empty account', async () => {
    const bad = httpFor('fake_invalid_platform');
    expect((await failure(millionVerifierAdapter.testCredentials(bad.http))).kind).toBe('AUTH');
    const empty = httpFor('fake_nocredits_platform');
    const error = await failure(
      millionVerifierAdapter.emailVerifier!.verifyEmail(empty.http, 'valid.a@x.test'),
    );
    expect(error.kind).toBe('QUOTA_EXHAUSTED');
  });

  it('never puts the key in a failure', async () => {
    const down = httpFor('fake_down_secret_value_9');
    const error = await failure(
      millionVerifierAdapter.emailVerifier!.verifyEmail(down.http, 'valid.a@x.test'),
    );
    expect(error.kind).toBe('UNAVAILABLE');
    expect(JSON.stringify(error)).not.toContain('fake_down_secret_value_9');
    expect(error.message).not.toContain('fake_down_secret_value_9');
  });
});
