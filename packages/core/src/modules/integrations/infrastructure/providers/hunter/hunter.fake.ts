import { FixtureTransport } from '../../fixture-transport.js';
import { PROVIDER_DEFINITIONS } from '../../provider-registry.js';

const ERRORS = {
  unauthorized: 'account.unauthorized',
  'rate-limited': 'account.rate-limited',
  unavailable: 'account.unavailable',
} as const;

function keywordsOf(body: unknown): string[] {
  const kw = (body as { keywords?: { include?: unknown } } | null)?.keywords?.include;
  return Array.isArray(kw) ? kw.filter((k): k is string => typeof k === 'string') : [];
}

/**
 * Fake Hunter (ADR-0044, ADR-0047): recorded-shape fixtures for the account, Discover and
 * Domain Search calls. Besides the shared key scenarios (`fake_invalid_`, `fake_ratelimited_`,
 * `fake_down_`), Hunter-specific ones:
 * - `fake_nodiscover_…`: the plan has no Discover access (403);
 * - `fake_quota_…`: the plan runs out of searches after the first company (429);
 * - plan keywords containing `bulk` → 100 large companies, `nothing` → no matches;
 * - domains `gmail.com` (webmail) and `empty-…`/`bulk-…` (nobody found).
 */
export function createHunterFake(dir?: string): FixtureTransport {
  return new FixtureTransport(
    'hunter',
    PROVIDER_DEFINITIONS.hunter.hosts,
    [
      { method: 'GET', path: '/v2/account', fixtures: { ok: 'account.ok', ...ERRORS } },
      {
        method: 'POST',
        path: '/v2/discover',
        fixtures: { ok: 'discover.ok', ...ERRORS },
        pick: ({ body, credential }) => {
          if (credential.startsWith('fake_nodiscover')) return 'discover.no-access';
          const keywords = keywordsOf(body).map((k) => k.toLowerCase());
          if (keywords.includes('nothing')) return 'discover.empty';
          if (keywords.includes('bulk')) return 'discover.bulk';
          return undefined;
        },
      },
      {
        method: 'GET',
        path: '/v2/domain-search',
        fixtures: { ok: 'domain-search.ok', ...ERRORS },
        pick: ({ url, credential }) => {
          const domain = (url.searchParams.get('domain') ?? '').toLowerCase();
          if (credential.startsWith('fake_quota') && domain !== 'fernhill-software.test') {
            return 'domain-search.quota';
          }
          if (domain === 'gmail.com') return 'domain-search.webmail';
          if (domain.startsWith('empty-') || domain.startsWith('bulk-')) {
            return 'domain-search.empty';
          }
          return undefined;
        },
      },
    ],
    (headers) => headers['x-api-key'],
    dir,
  );
}
