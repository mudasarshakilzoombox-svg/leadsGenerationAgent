import type { CompanyQuery, PeopleQuery } from '@lga/contracts';
import { INDUSTRIES } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import { ProviderError } from '../../provider-error.js';
import { ProviderHttp } from '../../provider-http.js';
import { PROVIDER_DEFINITIONS } from '../../provider-registry.js';
import { hunterAdapter } from './hunter.adapter.js';
import { createHunterFake } from './hunter.fake.js';
import {
  HUNTER_INDUSTRIES,
  departmentFrom,
  seniorityFrom,
  toHunterDiscover,
  toHunterPeople,
} from './hunter.mapping.js';

function httpFor(secret: string) {
  const fake = createHunterFake();
  const http = new ProviderHttp(fake, {
    provider: 'hunter',
    baseUrl: PROVIDER_DEFINITIONS.hunter.baseUrl,
    timeoutMs: 1_000,
    authHeaders: hunterAdapter.authHeaders(secret),
    errorMessage: (b) => hunterAdapter.errorMessage(b),
    classifyFailure: (s, b, r) => hunterAdapter.classifyFailure!(s, b, r),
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
const people: PeopleQuery = {
  seniorities: ['VP', 'DIRECTOR'],
  departments: ['Sales'],
  titleKeywords: [],
};

describe('Hunter mapping (ADR-0047)', () => {
  it('maps every one of our industries to at least one Hunter industry', () => {
    for (const industry of INDUSTRIES) {
      expect(HUNTER_INDUSTRIES[industry].length, industry).toBeGreaterThan(0);
    }
  });

  it('builds a Discover body from our vocabulary', () => {
    const { body, ignored } = toHunterDiscover(
      query({
        keywords: ['help desk'],
        excludeCountries: ['FR'],
        excludeIndustries: ['Gaming'],
        excludeDomains: ['rival.com'],
      }),
      25,
    );
    expect(body).toEqual({
      limit: 25,
      headquarters_location: {
        include: [{ country: 'US' }, { country: 'GB' }],
        exclude: [{ country: 'FR' }],
      },
      industry: {
        include: ['Software Development'],
        exclude: ['Computer Games', 'Mobile Gaming Apps'],
      },
      headcount: ['11-50', '51-200'],
      keywords: { include: ['help desk'], match: 'any' },
      organization: { exclude: { domain: ['rival.com'] } },
    });
    expect(ignored).toEqual([]);
  });

  it('reports plan fields Hunter cannot filter on, and caps excluded domains at 100', () => {
    const domains = Array.from({ length: 120 }, (_, i) => `d${i}.com`);
    const { body, ignored } = toHunterDiscover(
      query({ revenueRanges: ['1M-10M'], technologies: ['Salesforce'], excludeDomains: domains }),
      10,
    );
    expect(body.organization?.exclude.domain).toHaveLength(100);
    expect(ignored).toHaveLength(3);
    expect(ignored.join(' ')).toMatch(/revenue/i);
    expect(ignored.join(' ')).toMatch(/technologies/i);
  });

  it('never includes an industry that is also excluded', () => {
    const { body } = toHunterDiscover(
      query({ industries: ['Financial services', 'Fintech'], excludeIndustries: ['Fintech'] }),
      10,
    );
    expect(body.industry).toEqual({ exclude: ['Financial Services'] });
  });

  it('maps persona filters, dropping a seniority filter that selects every level', () => {
    expect(toHunterPeople(people)).toEqual({ seniority: 'executive', department: 'sales' });
    expect(
      toHunterPeople({
        seniorities: ['C_LEVEL', 'MANAGER', 'ENTRY'],
        departments: [],
        titleKeywords: [],
      }),
    ).toEqual({});
  });

  it('reads seniority from the title first, then Hunter’s level', () => {
    expect(seniorityFrom('Co-Founder & CEO', 'executive')).toBe('OWNER');
    expect(seniorityFrom('Chief Revenue Officer', null)).toBe('C_LEVEL');
    expect(seniorityFrom('VP of Sales', 'executive')).toBe('VP');
    expect(seniorityFrom('Head of Customer Support', 'executive')).toBe('DIRECTOR');
    expect(seniorityFrom('Sales Manager', 'senior')).toBe('MANAGER');
    expect(seniorityFrom('Marketing Coordinator', 'junior')).toBe('ENTRY');
    expect(seniorityFrom('Account Executive', 'senior')).toBe('SENIOR');
    expect(seniorityFrom(null, null)).toBeNull();
    // Hunter's "executive" alone still means Director when there is no title.
    expect(seniorityFrom(null, 'executive')).toBe('DIRECTOR');
  });

  it('does not promote staff titles that Hunter files under "executive"', () => {
    // Titles seen in a real Hunter run for Nigerian firms (2026-12-07).
    for (const title of [
      'Facility Officer',
      'Logistics Officer',
      'Document Production Officer',
      'Program Officer',
      'Quality Control Executive',
    ]) {
      expect(seniorityFrom(title, 'executive'), title).toBe('SENIOR');
    }
    // A title we cannot place is left unknown rather than taken as Director.
    expect(seniorityFrom('Facilities', 'executive')).toBeNull();
    // Leadership words still win over the staff words that share the title.
    expect(seniorityFrom('Chief Operating Officer', 'executive')).toBe('C_LEVEL');
    expect(seniorityFrom('Executive Director', 'executive')).toBe('DIRECTOR');
    expect(seniorityFrom('Executive Vice President', 'executive')).toBe('VP');
    expect(seniorityFrom('Vice President, Operations', 'executive')).toBe('VP');
    expect(seniorityFrom('President', 'executive')).toBe('C_LEVEL');
    expect(seniorityFrom('Executive Assistant', 'executive')).toBe('ENTRY');
    expect(seniorityFrom('Head of Network Operations', 'executive')).toBe('DIRECTOR');
    expect(seniorityFrom('Managing Director', 'executive')).toBe('C_LEVEL');
    expect(seniorityFrom('Chairman', 'executive')).toBe('C_LEVEL');
  });

  it('maps departments', () => {
    expect(departmentFrom('it')).toBe('Information technology');
    expect(departmentFrom('consulting')).toBeNull();
  });
});

describe('Hunter capability calls against fixtures', () => {
  it('searches companies (free Discover), deduplicating and capping at the limit', async () => {
    const { fake, http } = httpFor('fake_ok_1');
    const result = await hunterAdapter.companySearch!.searchCompanies(http, query(), 5);
    expect(result.total).toBe(1284);
    expect(result.companies).toHaveLength(5);
    expect(result.companies[0]).toEqual({
      domain: 'fernhill-software.test',
      name: 'Fernhill Software',
      personalEmails: 14,
    });
    expect(fake.calls).toEqual([
      { method: 'POST', host: 'api.hunter.io', path: '/v2/discover', scenario: 'ok' },
    ]);
  });

  it('refuses an unfiltered search before calling Hunter', async () => {
    const { fake, http } = httpFor('fake_ok_1');
    const error = await failure(
      hunterAdapter.companySearch!.searchCompanies(
        http,
        query({ industries: [], countries: [], employeeRanges: [] }),
        5,
      ),
    );
    expect(error.kind).toBe('BAD_REQUEST');
    expect(fake.calls).toEqual([]);
  });

  it('finds named people at a domain, never generic inboxes', async () => {
    const { http } = httpFor('fake_ok_1');
    const result = await hunterAdapter.peopleAtDomain!.searchDomain(
      http,
      'fernhill-software.test',
      people,
      10,
    );
    expect(result.webmail).toBe(false);
    expect(result.people.map((p) => p.email)).toEqual([
      'maya.chen@fernhill-software.test',
      'daniel.okafor@fernhill-software.test',
      'priya.nair@fernhill-software.test',
      'tom.becker@fernhill-software.test',
      'lena.hoffmann@fernhill-software.test',
    ]);
    expect(result.people[0]).toMatchObject({
      firstName: 'Maya',
      lastName: 'Chen',
      title: 'VP of Sales',
      seniority: 'VP',
      department: 'Sales',
      linkedinUrl: 'https://www.linkedin.com/in/maya-chen-fixture',
    });
  });

  it('flags webmail domains', async () => {
    const { http } = httpFor('fake_ok_1');
    const result = await hunterAdapter.peopleAtDomain!.searchDomain(http, 'gmail.com', people, 5);
    expect(result.webmail).toBe(true);
    expect(result.people).toEqual([]);
  });

  it('reads the searches left on the plan', async () => {
    const { http } = httpFor('fake_ok_1');
    await expect(hunterAdapter.searchQuota!.searchesRemaining(http)).resolves.toBe(22);
  });

  it('classifies Hunter’s own statuses', async () => {
    const noDiscover = await failure(
      hunterAdapter.companySearch!.searchCompanies(httpFor('fake_nodiscover_1').http, query(), 5),
    );
    expect(noDiscover.kind).toBe('PLAN_LIMITED');
    const quota = await failure(
      hunterAdapter.peopleAtDomain!.searchDomain(
        httpFor('fake_quota_1').http,
        'larkspur-health.test',
        people,
        5,
      ),
    );
    expect(quota.kind).toBe('QUOTA_EXHAUSTED');
    const limited = await failure(
      hunterAdapter.companySearch!.searchCompanies(httpFor('fake_ratelimited_1').http, query(), 5),
    );
    expect(limited.kind).toBe('RATE_LIMITED');
    expect(
      hunterAdapter.classifyFailure!(403, { errors: [{ id: 'too_many_requests' }] }, null),
    ).toBe('RATE_LIMITED');
    expect(hunterAdapter.classifyFailure!(401, {}, null)).toBeNull();
  });
});
