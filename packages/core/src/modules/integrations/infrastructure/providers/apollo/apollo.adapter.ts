import { z } from 'zod';
import type { ProviderFailureKind } from '../../../domain/index.js';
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
import { employeeRangeOf, linkedinUrl } from '../people.js';
import {
  confidenceOf,
  countryCodeOf,
  departmentOf,
  hasCompanyFilter,
  industryOf,
  seniorityOf,
  toApolloCompanySearch,
  toApolloPeople,
} from './apollo.mapping.js';

// Apollo.io, the second BYOK data provider (owner decision 2026-12-07, ADR-0056). Calls (REST
// API v1, key in the X-Api-Key header; credit costs are on the customer's Apollo plan):
// - GET  /api/v1/auth/health             free        credential test
// - POST /api/v1/mixed_companies/search  plan-based  companies matching filters (≤ 100 a page)
// - POST /api/v1/mixed_people/api_search free        people at one domain (no emails)
// - POST /api/v1/people/bulk_match       1 credit per email revealed (≤ 10 people)
// - POST /api/v1/people/match            1 credit per email revealed (ENR-01)
// - GET  /api/v1/organizations/enrich    plan-based  firmographics (ENR-03)
// Shapes follow Apollo's public docs; real mode waits on Apollo's written OK for use inside our
// product (API terms §3(g)(i)(1)) and on `pnpm provider:check apollo` passing.

const nullableString = z
  .string()
  .nullish()
  .transform((v) => v ?? null);

const HealthSchema = z.looseObject({
  healthy: z.boolean().nullish(),
  is_logged_in: z.boolean().nullish(),
});

const OrganizationSchema = z.looseObject({
  name: nullableString,
  primary_domain: nullableString,
  website_url: nullableString,
});

const CompanySearchSchema = z.looseObject({
  organizations: z.array(OrganizationSchema).nullish(),
  accounts: z.array(OrganizationSchema).nullish(),
  pagination: z.looseObject({ total_entries: z.number().int().nonnegative().nullish() }).nullish(),
});

const PeopleSearchSchema = z.looseObject({
  people: z
    .array(
      z.looseObject({
        id: z.string().min(1),
        title: nullableString,
        has_email: z.boolean().nullish(),
      }),
    )
    .nullish(),
});

const PersonSchema = z.looseObject({
  id: nullableString,
  first_name: nullableString,
  last_name: nullableString,
  title: nullableString,
  email: nullableString,
  email_status: nullableString,
  linkedin_url: nullableString,
  seniority: nullableString,
  departments: z.array(z.string()).nullish(),
});

const BulkMatchSchema = z.looseObject({
  matches: z.array(PersonSchema.nullable()).nullish(),
});

const MatchSchema = z.looseObject({ person: PersonSchema.nullish() });

const EnrichSchema = z.looseObject({
  organization: z
    .looseObject({
      name: nullableString,
      industry: nullableString,
      estimated_num_employees: z.union([z.number(), z.string()]).nullish(),
      country: nullableString,
      state: nullableString,
      city: nullableString,
      short_description: nullableString,
      founded_year: z.number().int().nullish(),
      technology_names: z.array(z.string()).nullish(),
    })
    .nullish(),
});

const ErrorBodySchema = z.looseObject({
  error: z.string().nullish(),
  message: z.string().nullish(),
  error_code: z.string().nullish(),
});

const cleanDomain = (domain: string): string =>
  domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/[/?#].*$/, '')
    .replace(/\.$/, '');

/** A domain the person's address belongs to, lower-cased. */
const emailDomain = (email: string): string =>
  email.slice(email.lastIndexOf('@') + 1).toLowerCase();

/** Apollo's people search returns at most 100 a page; bulk match takes 10 people at a time. */
const SEARCH_PAGE = 100;
const BULK_MATCH_MAX = 10;

export const apolloAdapter: ProviderAdapter = {
  key: 'apollo',

  authHeaders(secret) {
    return { 'x-api-key': secret };
  },

  errorMessage(body) {
    const parsed = ErrorBodySchema.safeParse(body);
    if (!parsed.success) return null;
    return parsed.data.error ?? parsed.data.message ?? null;
  },

  /**
   * 403: the endpoint is not in the customer's plan (or needs a master key, or a work-email
   * account on free plans). 422 "insufficient credits": the plan is out of credits. 429: the
   * rate limit; the generic mapping handles it and Retry-After.
   */
  classifyFailure(status, body): ProviderFailureKind | null {
    if (status === 403) return 'PLAN_LIMITED';
    if (status === 422) {
      const parsed = ErrorBodySchema.safeParse(body);
      const text = parsed.success
        ? `${parsed.data.error ?? ''} ${parsed.data.message ?? ''} ${parsed.data.error_code ?? ''}`
        : '';
      if (/credit/i.test(text)) return 'QUOTA_EXHAUSTED';
    }
    return null;
  },

  async testCredentials(http: ProviderHttp): Promise<CredentialCheck> {
    const health = await http.json({
      method: 'GET',
      path: '/api/v1/auth/health',
      schema: HealthSchema,
    });
    if (health.is_logged_in === false) {
      throw new ProviderError('AUTH', {
        provider: 'apollo',
        providerMessage: 'Apollo did not accept this API key.',
      });
    }
    // Apollo's health check does not name the plan.
    return { plan: null };
  },

  companySearch: {
    async searchCompanies(http, query, limit): Promise<CompanySearchResult> {
      const { body, ignored } = toApolloCompanySearch(query, limit);
      if (!hasCompanyFilter(body)) {
        throw new ProviderError('BAD_REQUEST', {
          provider: 'apollo',
          providerMessage: 'Add at least one country, industry, company size or keyword.',
        });
      }
      const res = await http.json({
        method: 'POST',
        path: '/api/v1/mixed_companies/search',
        body,
        schema: CompanySearchSchema,
      });
      const excluded = new Set(query.excludeDomains.map(cleanDomain));
      const seen = new Set<string>();
      const companies = [...(res.accounts ?? []), ...(res.organizations ?? [])].flatMap((org) => {
        const domain = cleanDomain(org.primary_domain ?? org.website_url ?? '');
        if (!domain || !domain.includes('.') || seen.has(domain) || excluded.has(domain)) {
          return [];
        }
        seen.add(domain);
        // Apollo does not say how many addresses it knows per company.
        return [{ domain, name: org.name, personalEmails: null }];
      });
      return {
        total: res.pagination?.total_entries ?? companies.length,
        companies: companies.slice(0, limit),
        ignored,
      };
    },
  },

  peopleAtDomain: {
    async searchDomain(http, domain, people, limit): Promise<DomainPeopleResult> {
      const target = cleanDomain(domain);
      const found = await http.json({
        method: 'POST',
        path: '/api/v1/mixed_people/api_search',
        body: {
          q_organization_domains_list: [target],
          ...toApolloPeople(people),
          page: 1,
          per_page: Math.min(SEARCH_PAGE, Math.max(limit * 2, limit)),
        },
        schema: PeopleSearchSchema,
      });
      // Only people Apollo has an address for are revealed (each reveal costs an Apollo credit).
      const ids = (found.people ?? [])
        .filter((p) => p.has_email !== false)
        .map((p) => p.id)
        .slice(0, Math.min(limit, BULK_MATCH_MAX));
      if (ids.length === 0) {
        return {
          domain: target,
          organization: null,
          webmail: false,
          disposable: false,
          people: [],
        };
      }
      const matched = await http.json({
        method: 'POST',
        path: '/api/v1/people/bulk_match',
        body: {
          details: ids.map((id) => ({ id })),
          reveal_personal_emails: false,
          reveal_phone_number: false,
        },
        schema: BulkMatchSchema,
      });
      const persons: PersonCandidate[] = (matched.matches ?? []).flatMap((p) => {
        const email = p?.email?.trim();
        // Business addresses only: Apollo is asked for work emails and must return a usable one.
        if (!p || !email || !email.includes('@') || confidenceOf(p.email_status) === null) {
          return [];
        }
        return [
          {
            email,
            firstName: p.first_name,
            lastName: p.last_name,
            title: p.title,
            seniority: seniorityOf(p.title, p.seniority),
            department: departmentOf(p.departments),
            linkedinUrl: linkedinUrl(p.linkedin_url),
            confidence: confidenceOf(p.email_status),
          },
        ];
      });
      return {
        domain: target,
        organization: null,
        webmail: false,
        disposable: false,
        // Addresses at other domains are kept only when they are the company's own (subdomains).
        people: persons
          .filter((p) => {
            const at = emailDomain(p.email);
            return at === target || at.endsWith(`.${target}`) || target.endsWith(`.${at}`);
          })
          .slice(0, limit),
      };
    },
  },

  emailFinder: {
    async findEmail(http, person): Promise<FoundEmail | null> {
      const res = await http.json({
        method: 'POST',
        path: '/api/v1/people/match',
        body: {
          first_name: person.firstName,
          last_name: person.lastName,
          domain: cleanDomain(person.domain),
          reveal_personal_emails: false,
          reveal_phone_number: false,
        },
        schema: MatchSchema,
      });
      const email = res.person?.email?.trim();
      const confidence = confidenceOf(res.person?.email_status);
      if (!email || !email.includes('@') || confidence === null) return null;
      return { email, confidence };
    },
  },

  companyEnrichment: {
    async enrichCompany(http, domain): Promise<CompanyProfile | null> {
      let res: z.infer<typeof EnrichSchema>;
      try {
        res = await http.json({
          method: 'GET',
          path: '/api/v1/organizations/enrich',
          query: { domain: cleanDomain(domain) },
          schema: EnrichSchema,
        });
      } catch (error) {
        // An unknown company is not a failure.
        if (error instanceof ProviderError && error.httpStatus === 404) return null;
        throw error;
      }
      const org = res.organization;
      if (!org) return null;
      const headcount = employeeRangeOf(org.estimated_num_employees);
      const founded = org.founded_year ?? null;
      return {
        name: org.name,
        industry: industryOf(org.industry),
        employeeRange: headcount.range,
        employeeCount: headcount.count,
        hqCountry: countryCodeOf(org.country),
        hqRegion: org.state,
        hqCity: org.city,
        description: org.short_description ? org.short_description.slice(0, 2000) : null,
        foundedYear: founded && founded > 1700 && founded <= 2100 ? founded : null,
        technologies: [
          ...new Set((org.technology_names ?? []).map((t) => t.trim()).filter(Boolean)),
        ].slice(0, 50),
      };
    },
  },
};
