import type { CompanyQuery, PeopleQuery } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import { ProviderError } from '../../provider-error.js';
import { ProviderHttp } from '../../provider-http.js';
import { PROVIDER_DEFINITIONS, providerCatalog } from '../../provider-registry.js';
import { apolloAdapter } from './apollo.adapter.js';
import { createApolloFake } from './apollo.fake.js';

function httpFor(secret = 'fake_ok_apollo1') {
  const fake = createApolloFake();
  const http = new ProviderHttp(fake, {
    provider: 'apollo',
    baseUrl: PROVIDER_DEFINITIONS.apollo.baseUrl,
    timeoutMs: 1_000,
    authHeaders: apolloAdapter.authHeaders(secret),
    errorMessage: (b) => apolloAdapter.errorMessage(b),
    classifyFailure: (s, b, r) => apolloAdapter.classifyFailure!(s, b, r),
    secrets: [secret],
  });
  return { fake, http };
}

async function failure(promise: Promise<unknown>): Promise<ProviderError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ProviderError);
  return error as ProviderError;
}

const query = (patch: Partial<CompanyQuery> = {}): CompanyQuery => ({
  industries: ['Software'],
  countries: ['US', 'GB'],
  employeeRanges: ['11-50', '51-200'],
  revenueRanges: [],
  technologies: [],
  keywords: [],
  excludeIndustries: [],
  excludeCountries: [],
  excludeDomains: [],
  ...patch,
});
const people: PeopleQuery = { seniorities: ['VP', 'DIRECTOR'], departments: [], titleKeywords: [] };

describe('Apollo adapter against recorded-shape fixtures (ADR-0056)', () => {
  it('tests a working key with the free health check', async () => {
    const { fake, http } = httpFor();
    await expect(apolloAdapter.testCredentials(http)).resolves.toEqual({ plan: null });
    expect(fake.calls).toEqual([
      { method: 'GET', host: 'api.apollo.io', path: '/api/v1/auth/health', scenario: 'ok' },
    ]);
  });

  it('maps a rejected key, the rate limit and outages', async () => {
    const auth = await failure(apolloAdapter.testCredentials(httpFor('fake_invalid_1').http));
    expect(auth.kind).toBe('AUTH');
    expect(auth.providerMessage).toBe('Invalid access credentials.');
    const limited = await failure(
      apolloAdapter.testCredentials(httpFor('fake_ratelimited_1').http),
    );
    expect(limited.kind).toBe('RATE_LIMITED');
    expect(limited.retryAfterSeconds).toBe(1);
    const down = await failure(apolloAdapter.testCredentials(httpFor('fake_down_1').http));
    expect(down.kind).toBe('UNAVAILABLE');
  });

  it('sends the key in a header, never in the URL', () => {
    expect(apolloAdapter.authHeaders('secret-key')).toEqual({ 'x-api-key': 'secret-key' });
  });

  it('classifies plan and credit failures', () => {
    expect(apolloAdapter.classifyFailure!(403, { error: 'not accessible' }, null)).toBe(
      'PLAN_LIMITED',
    );
    expect(apolloAdapter.classifyFailure!(422, { error: 'Insufficient credits' }, null)).toBe(
      'QUOTA_EXHAUSTED',
    );
    expect(apolloAdapter.classifyFailure!(422, { error: 'Bad domain' }, null)).toBeNull();
    expect(apolloAdapter.classifyFailure!(500, null, null)).toBeNull();
  });

  it('searches companies: dedupes accounts and organizations, drops excluded and domainless ones', async () => {
    const { fake, http } = httpFor();
    const result = await apolloAdapter.companySearch!.searchCompanies(
      http,
      query({ excludeDomains: ['https://www.northwind.test/'], technologies: ['HubSpot'] }),
      25,
    );
    expect(result.total).toBe(1284);
    const domains = result.companies.map((c) => c.domain);
    expect(domains).toHaveLength(10);
    expect(domains[0]).toBe('fernhill-software.test');
    expect(domains.filter((d) => d === 'fernhill-software.test')).toHaveLength(1);
    expect(domains).not.toContain('northwind.test');
    expect(result.companies.every((c) => c.personalEmails === null)).toBe(true);
    expect(result.ignored).toEqual([expect.stringContaining('Technologies')]);
    expect(fake.calls.map((c) => c.path)).toEqual(['/api/v1/mixed_companies/search']);
  });

  it('caps the companies at the limit and reads the empty answer', async () => {
    const capped = await apolloAdapter.companySearch!.searchCompanies(httpFor().http, query(), 3);
    expect(capped.companies).toHaveLength(3);
    const none = await apolloAdapter.companySearch!.searchCompanies(
      httpFor().http,
      query({ keywords: ['nothing'] }),
      25,
    );
    expect(none).toEqual({ total: 0, companies: [], ignored: [] });
  });

  it('refuses an unfiltered search without calling Apollo', async () => {
    const { fake, http } = httpFor();
    const error = await failure(
      apolloAdapter.companySearch!.searchCompanies(
        http,
        query({ industries: [], countries: [], employeeRanges: [] }),
        25,
      ),
    );
    expect(error.kind).toBe('BAD_REQUEST');
    expect(fake.calls).toEqual([]);
  });

  it('reports a plan without API access as PLAN_LIMITED', async () => {
    const error = await failure(
      apolloAdapter.companySearch!.searchCompanies(httpFor('fake_noaccess_1').http, query(), 25),
    );
    expect(error.kind).toBe('PLAN_LIMITED');
    expect(error.httpStatus).toBe(403);
  });

  it('finds people at a domain: reveals only people with an address, keeps usable work emails', async () => {
    const { fake, http } = httpFor();
    const result = await apolloAdapter.peopleAtDomain!.searchDomain(
      http,
      'fernhill-software.test',
      people,
      5,
    );
    expect(result).toMatchObject({
      domain: 'fernhill-software.test',
      webmail: false,
      disposable: false,
    });
    expect(result.people).toEqual([
      {
        email: 'maya.chen@fernhill-software.test',
        firstName: 'Maya',
        lastName: 'Chen',
        title: 'VP of Sales',
        seniority: 'VP',
        department: 'Sales',
        linkedinUrl: 'https://www.linkedin.com/in/maya-chen-fixture',
        confidence: 95,
      },
      {
        email: 'daniel.okafor@fernhill-software.test',
        firstName: 'Daniel',
        lastName: 'Okafor',
        title: 'Head of Customer Support',
        seniority: 'DIRECTOR',
        department: 'Customer success',
        linkedinUrl: null,
        confidence: 95,
      },
      {
        email: 'priya.nair@fernhill-software.test',
        firstName: 'Priya',
        lastName: 'Nair',
        title: 'Marketing Manager',
        seniority: 'MANAGER',
        department: 'Marketing',
        linkedinUrl: null,
        confidence: 50,
      },
    ]);
    expect(fake.calls.map((c) => c.path)).toEqual([
      '/api/v1/mixed_people/api_search',
      '/api/v1/people/bulk_match',
    ]);
  });

  it('does not call bulk match when nobody is found', async () => {
    const { fake, http } = httpFor();
    const result = await apolloAdapter.peopleAtDomain!.searchDomain(
      http,
      'empty-harbor.test',
      people,
      5,
    );
    expect(result.people).toEqual([]);
    expect(fake.calls.map((c) => c.path)).toEqual(['/api/v1/mixed_people/api_search']);
  });

  it('respects a smaller limit', async () => {
    const result = await apolloAdapter.peopleAtDomain!.searchDomain(
      httpFor().http,
      'fernhill-software.test',
      people,
      1,
    );
    expect(result.people.map((p) => p.firstName)).toEqual(['Maya']);
  });
});

describe('Apollo enrichment (ENR-01, ENR-03)', () => {
  it('finds an email with its confidence', async () => {
    const found = await apolloAdapter.emailFinder!.findEmail(httpFor().http, {
      firstName: 'Maya',
      lastName: 'Chen',
      domain: 'northwind.test',
    });
    expect(found).toEqual({ email: 'maya.chen@northwind.test', confidence: 95 });
  });

  it('returns null when Apollo has no match', async () => {
    await expect(
      apolloAdapter.emailFinder!.findEmail(httpFor().http, {
        firstName: 'Ann',
        lastName: 'Nobody',
        domain: 'northwind.test',
      }),
    ).resolves.toBeNull();
  });

  it('maps an organization to our vocabulary', async () => {
    const profile = await apolloAdapter.companyEnrichment!.enrichCompany(
      httpFor().http,
      'northwind.test',
    );
    expect(profile).toEqual({
      name: 'Fixture Org',
      industry: 'Software',
      employeeRange: '51-200',
      employeeCount: 140,
      hqCountry: 'US',
      hqRegion: 'Texas',
      hqCity: 'Austin',
      description: 'Fixture Org builds workflow software for operations teams.',
      foundedYear: 2014,
      technologies: ['Salesforce', 'HubSpot', 'Google Analytics'],
    });
  });

  it('returns null for an unknown company', async () => {
    await expect(
      apolloAdapter.companyEnrichment!.enrichCompany(httpFor().http, 'empty-harbor.test'),
    ).resolves.toBeNull();
  });
});

describe('catalog', () => {
  it('offers Hunter and Apollo in fake mode, never Apollo as our fallback', () => {
    expect(providerCatalog('fake').map((p) => p.key)).toEqual(['hunter', 'apollo']);
    expect(PROVIDER_DEFINITIONS.apollo.platformFallback).toBeFalsy();
    expect(PROVIDER_DEFINITIONS.apollo.realAdapter).toBe(false);
    expect(PROVIDER_DEFINITIONS.apollo.discoveryUnit).toBe('CREDIT');
  });
});
