import { z } from 'zod';
import type { ProviderFailureKind } from '../../../domain/index.js';
import { EMPLOYEE_RANGES, type EmployeeRange, type Industry } from '@lga/contracts';
import type {
  CompanyProfile,
  CompanySearchResult,
  CredentialCheck,
  DomainPeopleResult,
  FoundEmail,
  PersonCandidate,
  ProviderAdapter,
} from '../../adapter.js';
import { ProviderError } from '../../provider-error.js';
import type { ProviderHttp } from '../../provider-http.js';
import {
  departmentFrom,
  HUNTER_INDUSTRIES,
  hasDiscoverFilter,
  seniorityFrom,
  toHunterDiscover,
  toHunterPeople,
} from './hunter.mapping.js';

// Hunter.io, the first BYOK data provider (Gate 1, ADR-0044, ADR-0047). Calls (public API v2):
// - GET  /v2/account        free   credential test and searches left this period
// - POST /v2/discover       free   companies matching filters (≤ 100 per request)
// - GET  /v2/domain-search  1 search per domain with results   named people at one domain
// - GET  /v2/email-finder   1 search when an address is found   one named person (ENR-01)
// - GET  /v2/companies/find 1 credit when the company is known   firmographics (ENR-03)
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

const EmailFinderSchema = z.object({
  data: z.looseObject({
    email: nullableString,
    score: z.number().nullish(),
  }),
});

const CompanyFindSchema = z.object({
  data: z.looseObject({
    name: nullableString,
    description: nullableString,
    foundedYear: z.number().int().nullish(),
    geo: z
      .looseObject({
        city: nullableString,
        state: nullableString,
        countryCode: nullableString,
      })
      .nullish(),
    category: z.looseObject({ industry: nullableString }).nullish(),
    metrics: z
      .looseObject({
        employees: z.union([z.number(), z.string()]).nullish(),
      })
      .nullish(),
    tech: z.array(z.string()).nullish(),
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

/** Hunter's industry label → ours (the reverse of the Discover mapping), or null. */
const INDUSTRY_FROM_HUNTER: ReadonlyMap<string, Industry> = new Map(
  (Object.entries(HUNTER_INDUSTRIES) as Array<[Industry, readonly string[]]>).flatMap(
    ([ours, theirs]) => [
      [ours.toLowerCase(), ours] as const,
      ...theirs.map((t) => [t.toLowerCase(), ours] as const),
    ],
  ),
);

const RANGE_FLOORS: ReadonlyArray<readonly [number, EmployeeRange]> = EMPLOYEE_RANGES.map(
  (r) => [Number.parseInt(r, 10), r] as const,
);

/** A head count (number, or a bucket such as `51-200`) → our employee range. */
export function employeeRangeOf(value: number | string | null | undefined): {
  range: EmployeeRange | null;
  count: number | null;
} {
  if (value === null || value === undefined) return { range: null, count: null };
  if (typeof value === 'string') {
    const exact = (EMPLOYEE_RANGES as readonly string[]).find((r) => r === value.trim());
    if (exact) return { range: exact as EmployeeRange, count: null };
    // A bare number as text; other bucket styles (e.g. "1K-5K") are not guessed.
    return /^\d+$/.test(value.trim())
      ? employeeRangeOf(Number(value.trim()))
      : { range: null, count: null };
  }
  if (!Number.isFinite(value) || value < 1) return { range: null, count: null };
  let range: EmployeeRange | null = null;
  for (const [floor, r] of RANGE_FLOORS) if (value >= floor) range = r;
  return { range, count: Math.round(value) };
}

const COUNTRY = /^[A-Z]{2}$/;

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

  emailFinder: {
    async findEmail(http, person): Promise<FoundEmail | null> {
      const res = await http.json({
        method: 'GET',
        path: '/v2/email-finder',
        query: {
          domain: cleanDomain(person.domain),
          first_name: person.firstName,
          last_name: person.lastName,
        },
        schema: EmailFinderSchema,
      });
      const email = res.data.email?.trim();
      if (!email || !email.includes('@')) return null;
      return {
        email,
        confidence:
          typeof res.data.score === 'number'
            ? Math.max(0, Math.min(100, Math.round(res.data.score)))
            : null,
      };
    },
  },

  companyEnrichment: {
    async enrichCompany(http, domain): Promise<CompanyProfile | null> {
      let res: z.infer<typeof CompanyFindSchema>;
      try {
        res = await http.json({
          method: 'GET',
          path: '/v2/companies/find',
          query: { domain: cleanDomain(domain) },
          schema: CompanyFindSchema,
        });
      } catch (error) {
        // Hunter answers 404 for a company it does not know: not a failure.
        if (error instanceof ProviderError && error.httpStatus === 404) return null;
        throw error;
      }
      const d = res.data;
      const headcount = employeeRangeOf(d.metrics?.employees);
      const country = d.geo?.countryCode?.toUpperCase() ?? null;
      const founded = d.foundedYear ?? null;
      return {
        name: d.name,
        industry: d.category?.industry
          ? (INDUSTRY_FROM_HUNTER.get(d.category.industry.toLowerCase()) ?? null)
          : null,
        employeeRange: headcount.range,
        employeeCount: headcount.count,
        hqCountry: country && COUNTRY.test(country) ? country : null,
        hqRegion: d.geo?.state ?? null,
        hqCity: d.geo?.city ?? null,
        description: d.description ? d.description.slice(0, 2000) : null,
        foundedYear: founded && founded > 1700 && founded <= 2100 ? founded : null,
        technologies: [...new Set((d.tech ?? []).map((t) => t.trim()).filter(Boolean))].slice(
          0,
          50,
        ),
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
