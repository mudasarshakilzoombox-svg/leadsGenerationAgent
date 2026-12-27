import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { ProviderHttpResponse, ProviderRequest, ProviderTransport } from './transport.js';

/** packages/core/fixtures/providers, from both src/ and dist/. */
export const PROVIDER_FIXTURES_DIR = path.resolve(
  import.meta.dirname,
  '../../../../fixtures/providers',
);

const FixtureSchema = z.object({
  status: z.number().int().min(100).max(599),
  headers: z.record(z.string(), z.string()).default({}),
  body: z.unknown(),
});
export type ProviderFixture = z.infer<typeof FixtureSchema>;

/**
 * Scenario a fake picks from the credential, so the UI and tests can drive every path
 * (ADR-0044): `fake_invalid_…` → 401, `fake_ratelimited_…` → 429, `fake_down_…` → 503,
 * anything else succeeds.
 */
export type FakeScenario = 'ok' | 'unauthorized' | 'rate-limited' | 'unavailable';

export function scenarioForCredential(secret: string | undefined): FakeScenario {
  const s = (secret ?? '').toLowerCase();
  if (s.startsWith('fake_invalid')) return 'unauthorized';
  if (s.startsWith('fake_ratelimited')) return 'rate-limited';
  if (s.startsWith('fake_down')) return 'unavailable';
  return 'ok';
}

export interface FixtureRoute {
  method: ProviderRequest['method'];
  /** URL path, e.g. `/v2/account`. */
  path: string;
  /** Matches a path with ids in it (e.g. `/messages/{id}`) instead of `path`. */
  pathPattern?: RegExp;
  /** Fixture file stem per scenario, e.g. `{ ok: 'account.ok', unauthorized: '...' }`. */
  fixtures: Readonly<Record<FakeScenario, string>>;
  /**
   * Optional finer choice for the `ok` scenario from the request itself (query, JSON body, form,
   * credential), e.g. a per-domain answer. Returns a fixture stem, or undefined for the default.
   */
  pick?: (request: FixtureRequest) => string | undefined;
  /** Extra `{{name}}` values for the fixture body, computed from the request (fakes only). */
  vars?: (request: FixtureRequest) => Readonly<Record<string, string>>;
}

export interface FixtureRequest {
  url: URL;
  body: unknown;
  form: Readonly<Record<string, string>>;
  credential: string;
}

/**
 * Fake provider base (INTEGRATIONS.md §1.5): replays recorded responses from
 * `fixtures/providers/<provider>/<stem>.json` through the real wrapper, so retries, the breaker,
 * metering and error mapping run exactly as they would against the provider. It also checks
 * that the adapter only calls its allow-listed hosts.
 */
export class FixtureTransport implements ProviderTransport {
  /** Every request seen (method, host, path, scenario); never headers or bodies. */
  readonly calls: Array<{ method: string; host: string; path: string; scenario: FakeScenario }> =
    [];
  private readonly cache = new Map<string, ProviderFixture>();

  constructor(
    private readonly provider: string,
    private readonly hosts: readonly string[],
    private readonly routes: readonly FixtureRoute[],
    /** Reads the credential from the request's auth headers (or query, or form for OAuth). */
    private readonly credentialOf: (
      headers: Readonly<Record<string, string>>,
      url: URL,
      form: Readonly<Record<string, string>>,
    ) => string | undefined,
    private readonly dir: string = path.join(PROVIDER_FIXTURES_DIR, provider),
  ) {}

  send(request: ProviderRequest): Promise<ProviderHttpResponse> {
    // Errors surface as rejections, like a real transport.
    return Promise.resolve().then(() => this.respond(request));
  }

  private respond(request: ProviderRequest): ProviderHttpResponse {
    const url = new URL(request.url);
    if (url.protocol !== 'https:' || !this.hosts.includes(url.hostname)) {
      throw new Error(`Fake ${this.provider}: request to a host outside the allow-list`);
    }
    const route = this.routes.find(
      (r) =>
        r.method === request.method &&
        (r.pathPattern ? r.pathPattern.test(url.pathname) : r.path === url.pathname),
    );
    if (!route) {
      return { status: 404, header: () => null, body: { errors: [{ details: 'Not found' }] } };
    }
    const form = request.form ?? {};
    const raw = this.credentialOf(request.headers ?? {}, url, form);
    const scenario = scenarioForCredential(raw);
    this.calls.push({ method: request.method, host: url.hostname, path: url.pathname, scenario });
    const fixtureRequest: FixtureRequest = {
      url,
      body: request.body,
      form,
      credential: (raw ?? '').toLowerCase(),
    };
    const stem =
      (scenario === 'ok' ? route.pick?.(fixtureRequest) : undefined) ?? route.fixtures[scenario];
    const fixture = this.load(stem);
    const headers = new Map(Object.entries(fixture.headers).map(([k, v]) => [k.toLowerCase(), v]));
    const body = fillTemplate(fixture.body, url, route.vars?.(fixtureRequest) ?? {});
    // A string fixture body is a raw answer (e.g. a message's MIME).
    const text = typeof body === 'string' ? body : null;
    return {
      status: fixture.status,
      header: (name) => headers.get(name.toLowerCase()) ?? null,
      body: text === null ? body : null,
      ...(request.raw ? { bytes: Buffer.from(text ?? JSON.stringify(body), 'utf8') } : {}),
    };
  }

  private load(stem: string): ProviderFixture {
    if (!/^[a-z0-9.-]+$/.test(stem)) throw new Error(`Fake ${this.provider}: bad fixture stem`);
    const cached = this.cache.get(stem);
    if (cached) return cached;
    const raw: unknown = JSON.parse(readFileSync(path.join(this.dir, `${stem}.json`), 'utf8'));
    const fixture = FixtureSchema.parse(raw);
    this.cache.set(stem, fixture);
    return fixture;
  }
}

/** Query parameters a fixture body may echo as `{{name}}` (never the key parameters). */
const TEMPLATE_PARAMS = ['domain', 'email', 'first_name', 'last_name'] as const;

/**
 * A copy of the fixture body with `{{domain}}`, `{{email}}`, `{{first_name}}` and
 * `{{last_name}}` replaced by the request's query parameters, so one recorded answer serves any
 * company or person with distinct, stable values. A route's `vars` add more names.
 */
function fillTemplate(body: unknown, url: URL, vars: Readonly<Record<string, string>>): unknown {
  let json = JSON.stringify(body);
  const values: [string, string][] = [];
  for (const name of TEMPLATE_PARAMS) {
    const value = url.searchParams.get(name);
    if (value !== null) values.push([name, value]);
  }
  values.push(...Object.entries(vars));
  for (const [name, value] of values) {
    const safe = value.toLowerCase().replace(/[^a-z0-9.@+_-]/g, '');
    json = json.replaceAll(`{{${name}}}`, safe);
  }
  return JSON.parse(json) as unknown;
}
