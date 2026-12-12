// MBX-01, MBX-03 (ADR-0054): the Microsoft Graph and Gmail adapters against their fixtures, through
// the same ProviderHttp the wrapper uses: token exchange and refresh (rotated refresh token,
// `invalid_grant`), the account and inbox checks, revocation, form bodies and secret scrubbing.
import { describe, expect, it } from 'vitest';
import type { OAuthClient } from '../../adapter.js';
import { ProviderError } from '../../provider-error.js';
import { ProviderHttp } from '../../provider-http.js';
import { ProviderHttpClient } from '../../provider-http-client.js';
import { PROVIDER_DEFINITIONS } from '../../provider-registry.js';
import type { ProviderRequest, ProviderTransport } from '../../transport.js';
import { googleGmailAdapter } from '../google-gmail/google-gmail.adapter.js';
import { createGoogleGmailFake } from '../google-gmail/google-gmail.fake.js';
import { microsoftGraphAdapter } from '../microsoft-graph/microsoft-graph.adapter.js';
import { createMicrosoftGraphFake } from '../microsoft-graph/microsoft-graph.fake.js';
import { mailboxAuthorizeUrl } from './authorize-url.js';
import { fakeOAuthAddress, fakeOAuthToken } from './fake-oauth.js';

const CLIENT: OAuthClient = {
  clientId: 'client-id',
  clientSecret: 'client-secret-value',
  redirectUri: 'https://app.example/api/v1/mailboxes/oauth/microsoft/callback',
};

const ADAPTERS = {
  microsoft_graph: { adapter: microsoftGraphAdapter, fake: createMicrosoftGraphFake },
  google_gmail: { adapter: googleGmailAdapter, fake: createGoogleGmailFake },
} as const;

type Key = keyof typeof ADAPTERS;

/** Records every request (bodies too) before handing it to the fake. */
class Spy implements ProviderTransport {
  readonly requests: ProviderRequest[] = [];
  constructor(private readonly inner: ProviderTransport) {}
  send(request: ProviderRequest) {
    this.requests.push(request);
    return this.inner.send(request);
  }
}

function httpFor(key: Key, secret: string) {
  const { adapter, fake } = ADAPTERS[key];
  const spy = new Spy(fake());
  const http = new ProviderHttp(spy, {
    provider: key,
    baseUrl: PROVIDER_DEFINITIONS[key].baseUrl,
    timeoutMs: 1_000,
    authHeaders: adapter.authHeaders(secret),
    errorMessage: (b) => adapter.errorMessage(b),
    classifyFailure: (status, body, retryAfter) =>
      adapter.classifyFailure!(status, body, retryAfter),
    secrets: [secret],
  });
  return { adapter, spy, http };
}

async function failure(promise: Promise<unknown>): Promise<ProviderError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ProviderError);
  return error as ProviderError;
}

describe('fake OAuth tokens', () => {
  it('carry the address and the scenario', () => {
    const code = fakeOAuthToken('code', 'Sam@Contoso.test', { noSend: true });
    expect(code.startsWith('fake_ok_nosend_code.')).toBe(true);
    expect(fakeOAuthAddress(code)).toBe('sam@contoso.test');
    expect(fakeOAuthToken('rt', 'a@b.test', { scenario: 'invalid' })).toMatch(/^fake_invalid_rt\./);
    expect(fakeOAuthAddress('fake_ok_not-a-token')).toBeNull();
  });
});

describe.each(Object.keys(ADAPTERS) as Key[])('%s adapter', (key) => {
  it('exchanges a code (form body, PKCE, no auth header) and reads the account', async () => {
    const code = fakeOAuthToken('code', 'sam@contoso.test');
    const { adapter, spy, http } = httpFor(key, code);
    const tokens = await adapter.mailboxOAuth!.exchangeCode(http, CLIENT, {
      code,
      codeVerifier: 'verifier-123456789',
    });
    const request = spy.requests[0]!;
    expect(request.method).toBe('POST');
    expect(request.headers).toEqual({});
    expect(request.form).toMatchObject({
      grant_type: 'authorization_code',
      code,
      code_verifier: 'verifier-123456789',
      client_id: 'client-id',
      client_secret: 'client-secret-value',
      redirect_uri: CLIENT.redirectUri,
    });
    expect(tokens.refreshToken).toMatch(/^fake_ok_rt\./);
    expect(tokens.expiresInSeconds).toBe(3599);
    expect(tokens.scopes.join(' ')).toMatch(/send/i);

    const api = httpFor(key, tokens.accessToken);
    const account = await adapter.mailboxApi!.account(api.http);
    expect(account.email).toBe('sam@contoso.test');
    expect(account.id).toBeTruthy();
    await adapter.mailboxApi!.checkInbox(api.http);
    expect(api.spy.requests[0]!.headers).toEqual({
      authorization: `Bearer ${tokens.accessToken}`,
    });
    if (key === 'google_gmail') expect(account.historyId).toBe('482193');
  });

  it('reports a consent without the send scope', async () => {
    const code = fakeOAuthToken('code', 'sam@contoso.test', { noSend: true });
    const { adapter, http } = httpFor(key, code);
    const tokens = await adapter.mailboxOAuth!.exchangeCode(http, CLIENT, {
      code,
      codeVerifier: 'v',
    });
    expect(tokens.scopes.some((s) => /send/i.test(s))).toBe(false);
  });

  it('refreshes; a refused refresh token is AUTH (invalid_grant) without leaking it', async () => {
    const ok = fakeOAuthToken('rt', 'sam@contoso.test');
    const fresh = httpFor(key, ok);
    const tokens = await fresh.adapter.mailboxOAuth!.refresh(fresh.http, CLIENT, ok);
    expect(fresh.spy.requests[0]!.form).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: ok,
    });
    // Microsoft rotates the refresh token; Google keeps it.
    if (key === 'microsoft_graph') expect(tokens.refreshToken).toMatch(/^fake_ok_rt\./);
    else expect(tokens.refreshToken).toBeNull();

    const bad = fakeOAuthToken('rt', 'sam@contoso.test', { scenario: 'invalid' });
    const refused = httpFor(key, bad);
    const error = await failure(refused.adapter.mailboxOAuth!.refresh(refused.http, CLIENT, bad));
    expect(error.kind).toBe('AUTH');
    expect(error.httpStatus).toBe(400);
    expect(JSON.stringify(error)).not.toContain(bad);
    expect(error.providerMessage ?? '').not.toContain('client-secret-value');
  });

  it('maps a rejected access token, throttling and outages', async () => {
    for (const [scenario, kind] of [
      ['invalid', 'AUTH'],
      ['ratelimited', 'RATE_LIMITED'],
      ['down', 'UNAVAILABLE'],
    ] as const) {
      const token = fakeOAuthToken('at', 'sam@contoso.test', { scenario });
      const { adapter, http } = httpFor(key, token);
      expect((await failure(adapter.mailboxApi!.account(http))).kind).toBe(kind);
    }
  });

  it('sends raw MIME and looks a Message-ID up in sent mail (SND-03, ADR-0023)', async () => {
    const token = fakeOAuthToken('at', 'sam@contoso.test');
    const { adapter, spy, http } = httpFor(key, token);
    const raw = Buffer.from('Message-ID: <a.b@contoso.test>\r\nSubject: Hi\r\n\r\nHello\r\n');
    const sent = await adapter.mailboxApi!.sendMime!(http, { raw, threadId: null });
    const send = spy.requests.at(-1)!;
    expect(send.method).toBe('POST');
    if (key === 'microsoft_graph') {
      // Graph's MIME form: base64 text/plain, 202 without an id.
      expect(send.url).toMatch(/\/v1\.0\/me\/sendMail$/);
      expect(send.text).toEqual({ contentType: 'text/plain', data: raw.toString('base64') });
      expect(sent).toEqual({ providerMessageId: null, providerThreadId: null });
    } else {
      expect(send.url).toMatch(/\/gmail\/v1\/users\/me\/messages\/send$/);
      expect(send.body).toEqual({ raw: raw.toString('base64url') });
      expect(sent.providerMessageId).toBeTruthy();
      expect(sent.providerThreadId).toBeTruthy();
    }
    expect(await adapter.mailboxApi!.findSent!(http, "<a'b@contoso.test>")).toBe(false);
    const lookup = spy.requests.at(-1)!;
    expect(lookup.method).toBe('GET');
    const params = new URL(lookup.url).searchParams;
    if (key === 'microsoft_graph') {
      // OData string literal: single quotes doubled.
      expect(params.get('$filter')).toBe("internetMessageId eq '<a''b@contoso.test>'");
    } else {
      expect(params.get('q')).toBe("rfc822msgid:<a'b@contoso.test>");
    }
  });

  it('maps a refused send so it is never retried blindly', async () => {
    for (const [scenario, kind] of [
      ['invalid', 'AUTH'],
      ['ratelimited', 'RATE_LIMITED'],
    ] as const) {
      const token = fakeOAuthToken('at', 'sam@contoso.test', { scenario });
      const { adapter, http } = httpFor(key, token);
      const error = await failure(
        adapter.mailboxApi!.sendMime!(http, { raw: Buffer.from('x'), threadId: null }),
      );
      expect(error.kind).toBe(kind);
    }
  });
});

describe('Gmail revocation and token-endpoint errors', () => {
  it('revokes with a form body and no auth header', async () => {
    const token = fakeOAuthToken('rt', 'sam@gmail.test');
    const { spy, http } = httpFor('google_gmail', token);
    await googleGmailAdapter.mailboxOAuth!.revoke!(http, token);
    expect(spy.requests[0]).toMatchObject({
      method: 'POST',
      url: 'https://oauth2.googleapis.com/revoke',
      form: { token },
      headers: {},
    });
  });

  it('treats invalid_client as a platform problem, never the customer’s', () => {
    expect(microsoftGraphAdapter.classifyFailure!(401, { error: 'invalid_client' }, null)).toBe(
      'BAD_REQUEST',
    );
    expect(googleGmailAdapter.classifyFailure!(400, { error: 'invalid_grant' }, null)).toBe('AUTH');
    expect(googleGmailAdapter.classifyFailure!(503, null, null)).toBeNull();
  });
});

describe('ProviderHttpClient form bodies', () => {
  it('sends application/x-www-form-urlencoded and never JSON for a form', async () => {
    let seen: { headers: Headers; body: string } | null = null;
    const client = new ProviderHttpClient({
      provider: 'microsoft_graph',
      hosts: PROVIDER_DEFINITIONS.microsoft_graph.hosts,
      userAgent: 'test',
      fetchImpl: (_url, init) => {
        seen = {
          headers: new Headers(init?.headers),
          body: typeof init?.body === 'string' ? init.body : '',
        };
        return Promise.resolve(new Response('{}', { status: 200 }));
      },
    });
    await client.send({
      method: 'POST',
      url: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      form: { grant_type: 'refresh_token', refresh_token: 'a b&c' },
      timeoutMs: 1_000,
    });
    expect(seen!.headers.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(seen!.body).toBe('grant_type=refresh_token&refresh_token=a+b%26c');
  });
});

describe('consent URLs', () => {
  const params = {
    clientId: 'cid',
    redirectUri: 'https://app.example/cb',
    state: 'st',
    codeChallenge: 'ch',
    loginHint: 'sam@contoso.test',
  };

  it('Microsoft: least-privilege Graph scopes, PKCE S256, offline access', () => {
    const url = mailboxAuthorizeUrl('microsoft_graph', params);
    expect(url.origin + url.pathname).toBe(
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    );
    expect(url.searchParams.get('scope')).toBe(
      'https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/User.Read offline_access',
    );
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('login_hint')).toBe('sam@contoso.test');
  });

  it('Google: gmail.send and gmail.readonly only, offline with a consent prompt', () => {
    const url = mailboxAuthorizeUrl('google_gmail', params);
    expect(url.hostname).toBe('accounts.google.com');
    expect(url.searchParams.get('scope')).toBe(
      'https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly',
    );
    expect(url.searchParams.get('scope')).not.toMatch(/openid|email|modify/);
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
  });
});

// Inbox sync (SND-04, ADR-0063): the first cursor, a page of changes, a lost cursor's resync and
// the raw message, against the fixtures.
describe('inbox sync through the mail APIs', () => {
  const opts = {
    limit: 50,
    resyncSince: new Date('2026-12-09T10:00:00Z'),
    now: new Date('2026-12-12T10:00:00Z'),
  };
  const token = fakeOAuthToken('at', 'sam@contoso.test');

  it('Microsoft: {since} → filtered delta, a delta page, 410 → resync, $value bytes', async () => {
    const { adapter, spy, http } = httpFor('microsoft_graph', token);
    const api = adapter.mailboxApi!;
    const first = await api.inboxChanges!(http, { since: opts.resyncSince.toISOString() }, opts);
    const firstUrl = new URL(spy.requests.at(-1)!.url);
    expect(firstUrl.pathname).toBe('/v1.0/me/mailFolders/inbox/messages/delta');
    expect(firstUrl.searchParams.get('$filter')).toBe(
      'receivedDateTime ge 2026-12-09T10:00:00.000Z',
    );
    expect(first).toMatchObject({ messages: [], resynced: false, more: false });

    const page = await api.inboxChanges!(
      http,
      {
        deltaLink:
          'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=one',
      },
      opts,
    );
    expect(page.messages).toEqual([
      {
        id: 'gr-inbound-1',
        threadId: 'gc-inbound-1',
        receivedAt: new Date('2026-12-12T10:00:00Z'),
      },
    ]);
    expect(page.cursor).toEqual({
      deltaLink:
        'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=fake-after-one',
    });

    const gone = await api.inboxChanges!(
      http,
      {
        deltaLink:
          'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=gone',
      },
      opts,
    );
    expect(gone.resynced).toBe(true);

    // A stored link to another host is never followed: sync starts a fresh delta on Graph.
    await api.inboxChanges!(
      http,
      { deltaLink: 'https://evil.example/v1.0/me/messages/delta' },
      opts,
    );
    expect(new URL(spy.requests.at(-1)!.url).hostname).toBe('graph.microsoft.com');
    expect(spy.requests.some((r) => r.url.includes('evil.example'))).toBe(false);

    const raw = await api.rawMessage!(http, 'gr-inbound-1');
    expect(raw.truncated).toBe(false);
    expect(raw.raw.toString('utf8')).toContain('Auto-Submitted: auto-replied');
  });

  it('Gmail: the first sync takes the current historyId, history pages, 404 → resync, raw', async () => {
    const { adapter, http } = httpFor('google_gmail', token);
    const api = adapter.mailboxApi!;
    const first = await api.inboxChanges!(http, null, opts);
    expect(first.messages).toEqual([]);
    expect(first.cursor).toHaveProperty('historyId');

    const page = await api.inboxChanges!(http, { historyId: '777000' }, opts);
    expect(page.messages.map((m) => [m.id, m.threadId])).toEqual([
      ['gm-inbound-1', 'gt-inbound-1'],
    ]);
    expect(page.cursor).toEqual({ historyId: '777010' });

    const expired = await api.inboxChanges!(http, { historyId: '404000' }, opts);
    expect(expired.resynced).toBe(true);
    expect(expired.messages.length).toBeGreaterThan(0);

    const raw = await api.rawMessage!(http, 'gm-inbound-1');
    expect(raw.raw.toString('utf8')).toContain('Auto-Submitted: auto-replied');
  });
});
