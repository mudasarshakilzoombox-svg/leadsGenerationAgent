import { describe, expect, it, vi } from 'vitest';
import { ProviderError } from './provider-error.js';
import { ProviderHttpClient, redactedCause } from './provider-http-client.js';

function client(fetchImpl: typeof fetch, maxBodyBytes?: number) {
  return new ProviderHttpClient({
    provider: 'hunter',
    hosts: ['api.hunter.io'],
    userAgent: 'test-agent',
    fetchImpl,
    ...(maxBodyBytes ? { maxBodyBytes } : {}),
  });
}

const ok = (body: unknown, init: ResponseInit = {}) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
      ...init,
    }),
  );

async function failure(promise: Promise<unknown>): Promise<ProviderError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ProviderError);
  return error as ProviderError;
}

describe('ProviderHttpClient', () => {
  it('calls allow-listed https hosts with auth headers and parses JSON', async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => ok({ data: { a: 1 } }));
    const res = await client(fetchImpl).send({
      method: 'GET',
      url: 'https://api.hunter.io/v2/account',
      headers: { 'x-api-key': 'k' },
      timeoutMs: 1_000,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { a: 1 } });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.href).toBe('https://api.hunter.io/v2/account');
    expect(init.redirect).toBe('manual');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('k');
    expect((init.headers as Record<string, string>)['user-agent']).toBe('test-agent');
  });

  it('returns non-2xx answers for the caller to classify', async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => ok({ errors: [] }, { status: 401 }));
    const res = await client(fetchImpl).send({
      method: 'GET',
      url: 'https://api.hunter.io/v2/account',
      timeoutMs: 1_000,
    });
    expect(res.status).toBe(401);
  });

  it.each([
    ['http://api.hunter.io/v2/account', 'non-https'],
    ['https://evil.example/v2/account', 'host not allow-listed'],
    ['https://api.hunter.io.evil.example/x', 'host not allow-listed'],
    ['https://user:pass@api.hunter.io/x', 'credentials in URL'],
    ['not a url', 'invalid URL'],
  ])('refuses %s', async (url, reason) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const error = await failure(client(fetchImpl).send({ method: 'GET', url, timeoutMs: 1_000 }));
    expect(error.kind).toBe('BAD_REQUEST');
    expect(error.providerMessage).toContain(reason);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('treats redirects as unavailable instead of following them', async () => {
    const fetchImpl = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(null, { status: 302, headers: { location: 'https://evil.example' } }),
      ),
    );
    const error = await failure(
      client(fetchImpl).send({
        method: 'GET',
        url: 'https://api.hunter.io/v2/account',
        timeoutMs: 1_000,
      }),
    );
    expect(error.kind).toBe('UNAVAILABLE');
  });

  it('maps timeouts and network errors', async () => {
    const timeout = vi.fn<typeof fetch>(() =>
      Promise.reject(new DOMException('timed out', 'TimeoutError')),
    );
    expect(
      (
        await failure(
          client(timeout).send({
            method: 'GET',
            url: 'https://api.hunter.io/x',
            timeoutMs: 1,
          }),
        )
      ).kind,
    ).toBe('TIMEOUT');
    const network = vi.fn<typeof fetch>(() => Promise.reject(new TypeError('fetch failed')));
    expect(
      (
        await failure(
          client(network).send({
            method: 'GET',
            url: 'https://api.hunter.io/x',
            timeoutMs: 1,
          }),
        )
      ).kind,
    ).toBe('UNAVAILABLE');
  });

  it('caps the response size', async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => ok({ blob: 'x'.repeat(5_000) }));
    const error = await failure(
      client(fetchImpl, 1_000).send({
        method: 'GET',
        url: 'https://api.hunter.io/x',
        timeoutMs: 1_000,
      }),
    );
    expect(error.kind).toBe('INVALID_RESPONSE');
  });

  it('sends JSON bodies for POST', async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => ok({ ok: true }));
    await client(fetchImpl).send({
      method: 'POST',
      url: 'https://api.hunter.io/v2/x',
      body: { a: 1 },
      timeoutMs: 1_000,
    });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(init.body).toBe('{"a":1}');
    expect((init.headers as Record<string, string>)['content-type']).toBe('application/json');
  });
});

describe('redactedCause (query-string keys, ADR-0050)', () => {
  it('removes the key from the URL and the message', () => {
    const url = new URL(
      'https://api.millionverifier.com/api/v3/?api=sekret_value_1&email=a%40b.test',
    );
    const cause = redactedCause(
      new Error(`connect ECONNRESET ${url.href} (key sekret_value_1)`),
      url,
      ['api'],
    );
    expect(cause.message).not.toContain('sekret_value_1');
    expect(cause.message).toContain('api=REDACTED');
    expect(cause.name).toBe('Error');
  });
});
