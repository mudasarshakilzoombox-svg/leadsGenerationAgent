import { FixtureTransport, type FixtureRequest } from '../../fixture-transport.js';
import { PROVIDER_DEFINITIONS } from '../../provider-registry.js';

const ERRORS = {
  unauthorized: 'auth-health.unauthorized',
  'rate-limited': 'auth-health.rate-limited',
  unavailable: 'auth-health.unavailable',
} as const;

type Body = Readonly<Record<string, unknown>> | null;

const bodyOf = (request: FixtureRequest): Body =>
  request.body && typeof request.body === 'object' ? (request.body as Body) : null;

const stringsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

const lower = (value: unknown): string => (typeof value === 'string' ? value.toLowerCase() : '');

/** The domain a people search asks about (the first of `q_organization_domains_list`). */
const searchDomainOf = (request: FixtureRequest): string =>
  lower(stringsOf(bodyOf(request)?.q_organization_domains_list)[0]);

/** People-search ids look like `<domain>#<n>`, so bulk match can answer for the same company. */
const matchDomainOf = (request: FixtureRequest): string => {
  const details = bodyOf(request)?.details;
  const first = Array.isArray(details) ? (details[0] as { id?: unknown } | undefined) : undefined;
  const id = lower(first?.id);
  return id.includes('#') ? id.slice(0, id.indexOf('#')) : '';
};

/**
 * Fake Apollo (ADR-0044, ADR-0056): recorded-shape fixtures for the health, company search,
 * people search, bulk match, people match and organization enrich calls. Besides the shared key
 * scenarios (`fake_invalid_`, `fake_ratelimited_`, `fake_down_`), Apollo-specific ones:
 * - `fake_noaccess_…`: the plan has no API access to company search (403);
 * - plan keywords containing `bulk` → 100 companies with nobody to find, `nothing` → no matches;
 * - people search: `empty-…`/`bulk-…` domains find nobody;
 * - people match: found as first.last@domain, except `empty-…` domains or last names starting
 *   with `nobody` (not found); organization enrich: one profile for any domain except `empty-…`.
 */
export function createApolloFake(dir?: string): FixtureTransport {
  return new FixtureTransport(
    'apollo',
    PROVIDER_DEFINITIONS.apollo.hosts,
    [
      { method: 'GET', path: '/api/v1/auth/health', fixtures: { ok: 'auth-health.ok', ...ERRORS } },
      {
        method: 'POST',
        path: '/api/v1/mixed_companies/search',
        fixtures: { ok: 'companies-search.ok', ...ERRORS },
        pick: (request) => {
          if (request.credential.startsWith('fake_noaccess')) return 'companies-search.no-access';
          const tags = stringsOf(bodyOf(request)?.q_organization_keyword_tags).map((t) =>
            t.toLowerCase(),
          );
          if (tags.includes('nothing')) return 'companies-search.empty';
          if (tags.includes('bulk')) return 'companies-search.bulk';
          return undefined;
        },
      },
      {
        method: 'POST',
        path: '/api/v1/mixed_people/api_search',
        fixtures: { ok: 'people-search.ok', ...ERRORS },
        pick: (request) => {
          const domain = searchDomainOf(request);
          return domain.startsWith('empty-') || domain.startsWith('bulk-')
            ? 'people-search.empty'
            : undefined;
        },
        vars: (request) => ({ domain: searchDomainOf(request) }),
      },
      {
        method: 'POST',
        path: '/api/v1/people/bulk_match',
        fixtures: { ok: 'people-bulk-match.ok', ...ERRORS },
        vars: (request) => ({ domain: matchDomainOf(request) }),
      },
      {
        method: 'POST',
        path: '/api/v1/people/match',
        fixtures: { ok: 'people-match.ok', ...ERRORS },
        pick: (request) => {
          const body = bodyOf(request);
          if (
            lower(body?.domain).startsWith('empty-') ||
            lower(body?.last_name).startsWith('nobody')
          ) {
            return 'people-match.not-found';
          }
          return undefined;
        },
        vars: (request) => {
          const body = bodyOf(request);
          return {
            domain: lower(body?.domain),
            first_name: lower(body?.first_name),
            last_name: lower(body?.last_name),
          };
        },
      },
      {
        method: 'GET',
        path: '/api/v1/organizations/enrich',
        fixtures: { ok: 'organizations-enrich.ok', ...ERRORS },
        pick: ({ url }) =>
          (url.searchParams.get('domain') ?? '').toLowerCase().startsWith('empty-')
            ? 'organizations-enrich.not-found'
            : undefined,
      },
    ],
    (headers) => headers['x-api-key'],
    dir,
  );
}
