/* eslint-disable no-console -- a command-line tool: its output is the report. */
// `pnpm provider:check <target> [--record]` (ADR-0047, ADR-0050, ADR-0054): checks an adapter's
// request and response shapes against the LIVE API with the owner's own key or token, before the
// adapter is marked real (`realAdapter: true` in provider-registry.ts). Run it only on purpose:
//   HUNTER_CHECK_KEY=<your key> pnpm provider:check hunter
//   APOLLO_CHECK_KEY=<your key> pnpm provider:check apollo
//   MILLIONVERIFIER_CHECK_KEY=<your key> pnpm provider:check millionverifier
//   GRAPH_CHECK_TOKEN=<access token> pnpm provider:check microsoft_graph
//   GMAIL_CHECK_TOKEN=<access token> pnpm provider:check google_gmail
// Hunter calls: GET /v2/account (free), POST /v2/discover with every mapped industry (free,
// limit 1), GET /v2/domain-search for stripe.com (limit 1: 1 search), GET /v2/companies/find for
// stripe.com and GET /v2/email-finder for a role address pattern at stripe.com (1 request each).
// Apollo calls (ADR-0056; only after Apollo's written OK, LONG_LEAD_TASKS item 14): GET
// /api/v1/auth/health (free), POST /api/v1/mixed_companies/search once per mapped industry (60
// searches of 1 result, paced under the 50/min limit, so a tag that matches nothing shows up),
// POST /api/v1/mixed_people/api_search + people/bulk_match for stripe.com (limit 1: 1 Apollo
// credit), POST /api/v1/people/match (1 credit) and GET /api/v1/organizations/enrich for
// stripe.com.
// MillionVerifier calls: GET /api/v3/credits (free) and one verification of a role address
// (1 MillionVerifier credit).
// Mailbox targets take a short-lived access token for a test mailbox, with the mailbox scopes
// (Graph Explorer: Mail.Send Mail.Read User.Read; Google OAuth Playground: gmail.send
// gmail.readonly). Calls are read-only: the account (Graph /me, Gmail users.getProfile) and the
// inbox folder or label. No message is read or sent. The token exchange and refresh are checked by
// the first real connect on staging (LONG_LEAD_TASKS).
// The key is read from the shell only (never from .env) and never printed. Output is counts and
// pass/fail only. `--record` writes the raw answers, with people's data redacted, to
// fixtures/providers/<target>/recorded/ for comparing with the hand-written fixtures.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { type CompanyQuery, INDUSTRIES } from '@lga/contracts';
import { PROVIDER_FIXTURES_DIR } from './fixture-transport.js';
import { ProviderError } from './provider-error.js';
import { ProviderHttp } from './provider-http.js';
import { ProviderHttpClient } from './provider-http-client.js';
import { PROVIDER_DEFINITIONS } from './provider-registry.js';
import type { ProviderAdapter } from './adapter.js';
import { googleGmailAdapter } from './providers/google-gmail/google-gmail.adapter.js';
import { apolloAdapter } from './providers/apollo/apollo.adapter.js';
import { APOLLO_INDUSTRIES } from './providers/apollo/apollo.mapping.js';
import { hunterAdapter } from './providers/hunter/hunter.adapter.js';
import { microsoftGraphAdapter } from './providers/microsoft-graph/microsoft-graph.adapter.js';
import { millionVerifierAdapter } from './providers/millionverifier/millionverifier.adapter.js';
import type { ProviderHttpResponse, ProviderRequest, ProviderTransport } from './transport.js';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { record: { type: 'boolean', default: false } },
});

function fail(message: string): never {
  console.error(`provider:check: ${message}`);
  process.exit(2);
}

const TARGETS = {
  hunter: { keyVar: 'HUNTER_CHECK_KEY', what: 'API key', adapter: hunterAdapter },
  apollo: { keyVar: 'APOLLO_CHECK_KEY', what: 'API key', adapter: apolloAdapter },
  millionverifier: {
    keyVar: 'MILLIONVERIFIER_CHECK_KEY',
    what: 'API key',
    adapter: millionVerifierAdapter,
  },
  microsoft_graph: {
    keyVar: 'GRAPH_CHECK_TOKEN',
    what: 'access token',
    adapter: microsoftGraphAdapter,
  },
  google_gmail: { keyVar: 'GMAIL_CHECK_TOKEN', what: 'access token', adapter: googleGmailAdapter },
} as const satisfies Record<string, { keyVar: string; what: string; adapter: ProviderAdapter }>;
type Target = keyof typeof TARGETS;

const target = positionals[0] as Target | undefined;
if (!target || !Object.hasOwn(TARGETS, target)) {
  fail(`usage: pnpm provider:check <${Object.keys(TARGETS).join('|')}> [--record]`);
}
const { keyVar, what, adapter } = TARGETS[target];
const key = process.env[keyVar];
if (!key || key.startsWith('fake_')) {
  fail(`set ${keyVar} to a real ${target} ${what} in your shell for this one command`);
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

const def = PROVIDER_DEFINITIONS[target];
const transport = new RecordingTransport(
  new ProviderHttpClient({
    provider: target,
    hosts: def.hosts,
    userAgent: 'LeadGenAgent/1.0 (provider check)',
  }),
);
const http = new ProviderHttp(transport, {
  provider: target,
  baseUrl: def.baseUrl,
  timeoutMs: def.timeoutMs,
  authHeaders: adapter.authHeaders(key),
  ...(adapter.authQuery ? { authQuery: adapter.authQuery(key) } : {}),
  errorMessage: (b) => adapter.errorMessage(b),
  ...(adapter.classifyFailure ? { classifyFailure: adapter.classifyFailure.bind(adapter) } : {}),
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

if (target === 'hunter') await checkHunter();
else if (target === 'apollo') await checkApollo();
else if (target === 'millionverifier') await checkMillionVerifier();
else await checkMailbox();

/** Read-only mailbox calls; the address itself is never printed (only that one came back). */
async function checkMailbox(): Promise<void> {
  const api = adapter.mailboxApi!;
  const label = target === 'microsoft_graph' ? 'GET /v1.0/me' : 'GET /gmail/v1/users/me/profile';
  await check(label, async () => {
    const account = await api.account(http);
    return `account id ${account.id ? 'returned' : 'missing'}, address ${account.email.includes('@') ? 'returned' : 'missing'}${target === 'google_gmail' ? `, historyId ${account.historyId ? 'returned' : 'missing'}` : ''}`;
  });
  await check(
    target === 'microsoft_graph'
      ? 'GET /v1.0/me/mailFolders/inbox'
      : 'GET /gmail/v1/users/me/labels/INBOX',
    async () => {
      await api.checkInbox(http);
      return 'inbox readable';
    },
  );
}

async function checkMillionVerifier(): Promise<void> {
  await check('GET /api/v3/credits', async () => {
    await millionVerifierAdapter.testCredentials(http);
    return 'key accepted';
  });
  await check('GET /api/v3/ (info@stripe.com, 1 credit)', async () => {
    const result = await millionVerifierAdapter.emailVerifier!.verifyEmail(http, 'info@stripe.com');
    return `${result.result}${result.subStatus ? ` (${result.subStatus})` : ''}`;
  });
}

async function checkApollo(): Promise<void> {
  const company = (patch: Partial<CompanyQuery>): CompanyQuery => ({
    industries: [],
    countries: [],
    employeeRanges: [],
    revenueRanges: [],
    technologies: [],
    keywords: [],
    excludeIndustries: [],
    excludeCountries: [],
    excludeDomains: [],
    ...patch,
  });
  await check('GET /api/v1/auth/health', async () => {
    await apolloAdapter.testCredentials(http);
    return 'key accepted';
  });

  await check('POST /api/v1/mixed_companies/search (every mapped industry)', async () => {
    const unmatched: string[] = [];
    for (const industry of INDUSTRIES) {
      const result = await apolloAdapter.companySearch!.searchCompanies(
        http,
        company({ industries: [industry] }),
        1,
      );
      if (result.total === 0)
        unmatched.push(`${industry} (${APOLLO_INDUSTRIES[industry].join(', ')})`);
      // Apollo allows 50 searches a minute on most plans.
      await new Promise((resolve) => setTimeout(resolve, 1_300));
    }
    if (unmatched.length) {
      throw new ProviderError('BAD_REQUEST', {
        provider: 'apollo',
        providerMessage: `no companies for: ${unmatched.join('; ')}`,
      });
    }
    return `${INDUSTRIES.length} industries matched companies`;
  });

  await check(
    'POST /api/v1/mixed_people/api_search + people/bulk_match (stripe.com, 1 credit)',
    async () => {
      const result = await apolloAdapter.peopleAtDomain!.searchDomain(
        http,
        'stripe.com',
        { seniorities: ['DIRECTOR'], departments: [], titleKeywords: [] },
        1,
      );
      return `${result.people.length} person returned`;
    },
  );

  await check('POST /api/v1/people/match (stripe.com, 1 credit)', async () => {
    const found = await apolloAdapter.emailFinder!.findEmail(http, {
      firstName: 'Patrick',
      lastName: 'Collison',
      domain: 'stripe.com',
    });
    return found ? `found, confidence ${found.confidence}` : 'not found';
  });

  await check('GET /api/v1/organizations/enrich (stripe.com)', async () => {
    const profile = await apolloAdapter.companyEnrichment!.enrichCompany(http, 'stripe.com');
    if (!profile) return 'not found';
    const filled = Object.values(profile).filter(
      (v) => v !== null && !(Array.isArray(v) && !v.length),
    );
    return `${filled.length} fields, industry ${profile.industry ?? 'unmapped'}`;
  });
}

async function checkHunter(): Promise<void> {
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

  await check('GET /v2/companies/find (stripe.com)', async () => {
    const profile = await hunterAdapter.companyEnrichment!.enrichCompany(http, 'stripe.com');
    if (!profile) return 'not found';
    const filled = Object.values(profile).filter(
      (v) => v !== null && !(Array.isArray(v) && !v.length),
    );
    return `${filled.length} fields, industry ${profile.industry ?? 'unmapped'}`;
  });

  await check('GET /v2/email-finder (stripe.com)', async () => {
    const found = await hunterAdapter.emailFinder!.findEmail(http, {
      firstName: 'Patrick',
      lastName: 'Collison',
      domain: 'stripe.com',
    });
    return found ? `found, confidence ${found.confidence}` : 'not found';
  });
}

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.call}  ${r.detail}`);

if (values.record) {
  const dir = path.join(PROVIDER_FIXTURES_DIR, target, 'recorded');
  mkdirSync(dir, { recursive: true });
  for (const [pathname, res] of transport.answers) {
    const name =
      pathname
        .replace(/^\/(v2|api\/v1|api\/v3|v1\.0|gmail\/v1\/users)\/?/, '')
        .replaceAll('/', '-') || 'verify';
    const fixture = {
      _fixture: `Recorded from the live ${def.name} API by provider:check on ${new Date().toISOString().slice(0, 10)}; people's data redacted.`,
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
    // Apollo people.
    'name',
    'title',
    'headline',
    'linkedin_url',
    'twitter_url',
    'github_url',
    'facebook_url',
    'photo_url',
    'last_name_obfuscated',
    // Mailbox accounts (Graph /me, Gmail profile).
    'id',
    'mail',
    'userPrincipalName',
    'emailAddress',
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
