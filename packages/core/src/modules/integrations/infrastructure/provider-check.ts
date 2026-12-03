/* eslint-disable no-console -- a command-line tool: its output is the report. */
// `pnpm provider:check hunter [--record]` (ADR-0047): checks the Hunter adapter's request and
// response shapes against the LIVE API with the owner's own key, before the adapter is marked
// real (`realAdapter: true` in provider-registry.ts). Run it only on purpose:
//   HUNTER_CHECK_KEY=<your key> pnpm provider:check hunter
// Calls: GET /v2/account (free), POST /v2/discover with every mapped industry (free, limit 1),
// GET /v2/domain-search for stripe.com (limit 1: uses 1 search from your Hunter plan).
// The key is read from the shell only (never from .env) and never printed. Output is counts and
// pass/fail only. `--record` writes the raw answers, with people's data redacted, to
// fixtures/providers/hunter/recorded/ for comparing with the hand-written fixtures.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { INDUSTRIES } from '@lga/contracts';
import { PROVIDER_FIXTURES_DIR } from './fixture-transport.js';
import { ProviderError } from './provider-error.js';
import { ProviderHttp } from './provider-http.js';
import { ProviderHttpClient } from './provider-http-client.js';
import { PROVIDER_DEFINITIONS } from './provider-registry.js';
import { hunterAdapter } from './providers/hunter/hunter.adapter.js';
import type { ProviderHttpResponse, ProviderRequest, ProviderTransport } from './transport.js';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { record: { type: 'boolean', default: false } },
});

function fail(message: string): never {
  console.error(`provider:check: ${message}`);
  process.exit(2);
}

if (positionals[0] !== 'hunter') fail('usage: pnpm provider:check hunter [--record]');
const key = process.env.HUNTER_CHECK_KEY;
if (!key || key.startsWith('fake_')) {
  fail('set HUNTER_CHECK_KEY to a real Hunter API key in your shell for this one command');
}

/** Keeps the last raw answer per path, for --record. */
class RecordingTransport implements ProviderTransport {
  readonly answers = new Map<string, ProviderHttpResponse>();
  constructor(private readonly inner: ProviderTransport) {}
  async send(request: ProviderRequest): Promise<ProviderHttpResponse> {
    const res = await this.inner.send(request);
    this.answers.set(new URL(request.url).pathname, res);
    return res;
  }
}

const def = PROVIDER_DEFINITIONS.hunter;
const transport = new RecordingTransport(
  new ProviderHttpClient({
    provider: 'hunter',
    hosts: def.hosts,
    userAgent: 'LeadGenAgent/1.0 (provider check)',
  }),
);
const http = new ProviderHttp(transport, {
  provider: 'hunter',
  baseUrl: def.baseUrl,
  timeoutMs: def.timeoutMs,
  authHeaders: hunterAdapter.authHeaders(key),
  errorMessage: (b) => hunterAdapter.errorMessage(b),
  classifyFailure: (s, b, r) => hunterAdapter.classifyFailure!(s, b, r),
  secrets: [key],
});

const results: Array<{ call: string; ok: boolean; detail: string }> = [];
async function check(call: string, run: () => Promise<string>): Promise<void> {
  try {
    results.push({ call, ok: true, detail: await run() });
  } catch (error) {
    const detail =
      error instanceof ProviderError
        ? `${error.kind}${error.httpStatus ? ` (${error.httpStatus})` : ''}: ${error.providerMessage ?? ''}`
        : 'unexpected error';
    results.push({ call, ok: false, detail });
  }
}

await check('GET /v2/account', async () => {
  const check = await hunterAdapter.testCredentials(http);
  const remaining = await hunterAdapter.searchQuota!.searchesRemaining(http);
  return `plan ${check.plan ?? 'unknown'}, searches left ${remaining ?? 'unknown'}`;
});

await check('POST /v2/discover (every mapped industry)', async () => {
  const result = await hunterAdapter.companySearch!.searchCompanies(
    http,
    {
      industries: [...INDUSTRIES].slice(0, 20),
      countries: ['US'],
      employeeRanges: ['51-200'],
      revenueRanges: [],
      technologies: [],
      keywords: [],
      excludeIndustries: [...INDUSTRIES].slice(20, 40),
      excludeCountries: [],
      excludeDomains: [],
    },
    1,
  );
  const rest = await hunterAdapter.companySearch!.searchCompanies(
    http,
    {
      industries: [...INDUSTRIES].slice(40),
      countries: ['GB'],
      employeeRanges: [],
      revenueRanges: [],
      technologies: [],
      keywords: ['software'],
      excludeIndustries: [],
      excludeCountries: [],
      excludeDomains: ['example.com'],
    },
    1,
  );
  return `${result.total} + ${rest.total} companies matched; ${result.companies.length + rest.companies.length} returned`;
});

await check('GET /v2/domain-search (stripe.com, 1 search)', async () => {
  const result = await hunterAdapter.peopleAtDomain!.searchDomain(
    http,
    'stripe.com',
    { seniorities: ['DIRECTOR'], departments: [], titleKeywords: [] },
    1,
  );
  return `${result.people.length} person returned, webmail ${result.webmail}`;
});

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.call}  ${r.detail}`);

if (values.record) {
  const dir = path.join(PROVIDER_FIXTURES_DIR, 'hunter', 'recorded');
  mkdirSync(dir, { recursive: true });
  for (const [pathname, res] of transport.answers) {
    const name = pathname.replace(/^\/v2\//, '').replaceAll('/', '-');
    const fixture = {
      _fixture: `Recorded from the live Hunter API by provider:check on ${new Date().toISOString().slice(0, 10)}; people's data redacted.`,
      status: res.status,
      headers: {},
      body: redact(res.body),
    };
    writeFileSync(path.join(dir, `${name}.json`), `${JSON.stringify(fixture, null, 2)}\n`);
  }
  console.log(`Recorded ${transport.answers.size} answers to ${dir}`);
}

process.exit(results.every((r) => r.ok) ? 0 : 1);

/** Replaces people's data (names, addresses, profiles, phone numbers) with placeholders. */
function redact(value: unknown): unknown {
  const PEOPLE = new Set([
    'value',
    'email',
    'first_name',
    'last_name',
    'position',
    'position_raw',
    'linkedin',
    'twitter',
    'phone_number',
    'uri',
  ]);
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        PEOPLE.has(k) && typeof v === 'string' ? 'REDACTED' : redact(v),
      ]),
    );
  }
  if (typeof value === 'string' && /@/.test(value)) return 'REDACTED';
  return value;
}
