import { z } from 'zod';
import type { ProviderFailureKind } from '../../../domain/index.js';
import type {
  CompanySearchResult,
  CredentialCheck,
  DomainPeopleResult,
  PersonCandidate,
  ProviderAdapter,
} from '../../adapter.js';
import { ProviderError } from '../../provider-error.js';
import type { ProviderHttp } from '../../provider-http.js';
import {
  departmentFrom,
  hasDiscoverFilter,
  seniorityFrom,
  toHunterDiscover,
  toHunterPeople,
} from './hunter.mapping.js';

// Hunter.io, the first BYOK data provider (Gate 1, ADR-0044, ADR-0047). Calls (public API v2):
// - GET  /v2/account        free   credential test and searches left this period
// - POST /v2/discover       free   companies matching filters (≤ 100 per request)
// - GET  /v2/domain-search  1 search per domain with results   named people at one domain
// Shapes follow Hunter's public docs; `pnpm provider:check hunter` checks them against the live
// API with the owner's key, and the adapter is marked real only after it passes.

const nullableString = z
  .string()
  .nullish()
  .transform((v) => v ?? null);

const AccountSchema = z.object({
  data: z.looseObject({
    plan_name: z.string().nullish(),
    requests: z
      .looseObject({
        searches: z
          .looseObject({
            used: z.number().nullish(),
            available: z.number().nullish(),
            remaining: z.number().nullish(),
          })
          .nullish(),
      })
      .nullish(),
  }),
});

const DiscoverSchema = z.object({
  data: z.array(
    z.looseObject({
      domain: z.string().min(1),
      organization: nullableString,
      emails_count: z
        .looseObject({ personal: z.number().nullish(), total: z.number().nullish() })
        .nullish(),
    }),
  ),
  meta: z.looseObject({ results: z.number().int().nonnegative().nullish() }),
});

const DomainSearchSchema = z.object({
  data: z.looseObject({
    domain: nullableString,
    organization: nullableString,
    webmail: z.boolean().nullish(),
    disposable: z.boolean().nullish(),
    emails: z
      .array(
        z.looseObject({
          value: z.string().min(3),
          type: nullableString,
          confidence: z.number().nullish(),
          first_name: nullableString,
          last_name: nullableString,
          position: nullableString,
          seniority: nullableString,
          department: nullableString,
          linkedin: nullableString,
        }),
      )
      .nullish(),
  }),
});

const ErrorBodySchema = z.object({
  errors: z
    .array(z.looseObject({ details: z.string().nullish(), id: z.string().nullish() }))
    .min(1),
});

function errorId(body: unknown): string | null {
  const parsed = ErrorBodySchema.safeParse(body);
  return parsed.success ? (parsed.data.errors[0]?.id ?? null) : null;
}

const cleanDomain = (domain: string): string =>
  domain
    .trim()
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/\.$/, '');

/** Hunter returns LinkedIn handles or full URLs; we keep only full https URLs on linkedin.com. */
function linkedinUrl(value: string | null): string | null {
  if (!value) return null;
  const url = /^https?:\/\//i.test(value) ? value : `https://www.linkedin.com/in/${value}`;
  try {
    const parsed = new URL(url);
    return parsed.hostname.endsWith('linkedin.com')
      ? `https://${parsed.hostname}${parsed.pathname}`
      : null;
  } catch {
    return null;
  }
}

export const hunterAdapter: ProviderAdapter = {
  key: 'hunter',

  authHeaders(secret) {
    return { 'x-api-key': secret };
  },

  errorMessage(body) {
    const parsed = ErrorBodySchema.safeParse(body);
    if (!parsed.success) return null;
    const first = parsed.data.errors[0];
    return first?.details ?? first?.id ?? null;
  },

  /**
   * Hunter's statuses differ from the generic mapping: 403 is its rate limit (except
   * `no_discover_access`), and 429 is "usage limit reached" (the customer's plan is out of
   * searches) unless it carries Retry-After, which only a rate limit does.
   */
  classifyFailure(status, body, retryAfter): ProviderFailureKind | null {
    const id = errorId(body);
    if (status === 403) return id === 'no_discover_access' ? 'PLAN_LIMITED' : 'RATE_LIMITED';
    if (status === 429) return retryAfter ? 'RATE_LIMITED' : 'QUOTA_EXHAUSTED';
    if (status === 400 && id === 'pagination_error') return 'PLAN_LIMITED';
    return null;
  },

  async testCredentials(http: ProviderHttp): Promise<CredentialCheck> {
    const account = await http.json({ method: 'GET', path: '/v2/account', schema: AccountSchema });
    return { plan: account.data.plan_name ?? null };
  },

  searchQuota: {
    async searchesRemaining(http) {
      const account = await http.json({
        method: 'GET',
        path: '/v2/account',
        schema: AccountSchema,
      });
      const searches = account.data.requests?.searches;
      if (!searches) return null;
      if (typeof searches.remaining === 'number') return Math.max(0, searches.remaining);
      if (typeof searches.available === 'number' && typeof searches.used === 'number') {
        return Math.max(0, searches.available - searches.used);
      }
      return null;
    },
  },

  companySearch: {
    async searchCompanies(http, query, limit): Promise<CompanySearchResult> {
      const { body, ignored } = toHunterDiscover(query, limit);
      if (!hasDiscoverFilter(body)) {
        // Hunter refuses an unfiltered Discover; say so in our words instead of a 400.
        throw new ProviderError('BAD_REQUEST', {
          provider: 'hunter',
          providerMessage: 'Add at least one country, industry, company size or keyword.',
        });
      }
      const res = await http.json({
        method: 'POST',
        path: '/v2/discover',
        body,
        schema: DiscoverSchema,
      });
      const seen = new Set<string>();
      const companies = res.data.flatMap((row) => {
        const domain = cleanDomain(row.domain);
        if (!domain || seen.has(domain)) return [];
        seen.add(domain);
        return [
          {
            domain,
            name: row.organization,
            personalEmails: row.emails_count?.personal ?? null,
          },
        ];
      });
      return {
        total: res.meta.results ?? companies.length,
        companies: companies.slice(0, limit),
        ignored,
      };
    },
  },

  peopleAtDomain: {
    async searchDomain(http, domain, people, limit): Promise<DomainPeopleResult> {
      const filters = toHunterPeople(people);
      const res = await http.json({
        method: 'GET',
        path: '/v2/domain-search',
        query: { domain, type: 'personal', limit, ...filters },
        schema: DomainSearchSchema,
      });
      const persons: PersonCandidate[] = (res.data.emails ?? [])
        // Named business contacts only: never generic inboxes (info@, sales@).
        .filter((e) => e.type === null || e.type === 'personal')
        .map((e) => ({
          email: e.value.trim(),
          firstName: e.first_name,
          lastName: e.last_name,
          title: e.position,
          seniority: seniorityFrom(e.position, e.seniority),
          department: departmentFrom(e.department),
          linkedinUrl: linkedinUrl(e.linkedin),
          confidence: typeof e.confidence === 'number' ? e.confidence : null,
        }))
        .slice(0, limit);
      return {
        domain: cleanDomain(res.data.domain ?? domain),
        organization: res.data.organization,
        webmail: res.data.webmail === true,
        disposable: res.data.disposable === true,
        people: persons,
      };
    },
  },
};
