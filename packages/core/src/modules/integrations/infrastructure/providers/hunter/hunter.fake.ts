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
 * - domains `gmail.com` (webmail) and `empty-…`/`bulk-…` (nobody found);
 * - email finder: found as first.last@domain, except `empty-…` domains or last names starting
 *   with `nobody` (not found); companies/find: one profile for any domain except `empty-…` (404).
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
      {
        method: 'GET',
        path: '/v2/email-finder',
        fixtures: { ok: 'email-finder.ok', ...ERRORS },
        pick: ({ url }) => {
          const domain = (url.searchParams.get('domain') ?? '').toLowerCase();
          const last = (url.searchParams.get('last_name') ?? '').toLowerCase();
          if (domain.startsWith('empty-') || last.startsWith('nobody')) {
            return 'email-finder.not-found';
          }
          return undefined;
        },
      },
      {
        method: 'GET',
        path: '/v2/companies/find',
        fixtures: { ok: 'companies-find.ok', ...ERRORS },
        pick: ({ url }) => {
          const domain = (url.searchParams.get('domain') ?? '').toLowerCase();
          return domain.startsWith('empty-') ? 'companies-find.not-found' : undefined;
        },
      },
    ],
    (headers) => headers['x-api-key'],
    dir,
  );
}
