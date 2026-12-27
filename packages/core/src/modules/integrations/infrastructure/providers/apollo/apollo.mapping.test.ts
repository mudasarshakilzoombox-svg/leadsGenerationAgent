import { EMPLOYEE_RANGES, INDUSTRIES, SENIORITIES, type CompanyQuery } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import {
  APOLLO_HEADCOUNTS,
  APOLLO_INDUSTRIES,
  APOLLO_SENIORITY,
  confidenceOf,
  countryCodeOf,
  countryNameOf,
  departmentOf,
  hasCompanyFilter,
  industryOf,
  seniorityOf,
  toApolloCompanySearch,
  toApolloPeople,
} from './apollo.mapping.js';

const query = (patch: Partial<CompanyQuery> = {}): CompanyQuery => ({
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

describe('Apollo mapping (ADR-0056)', () => {
  it('maps every industry, head-count range and seniority', () => {
    for (const industry of INDUSTRIES)
      expect(APOLLO_INDUSTRIES[industry].length).toBeGreaterThan(0);
    for (const range of EMPLOYEE_RANGES) expect(APOLLO_HEADCOUNTS[range]).toMatch(/^\d+,\d+$/);
    for (const seniority of SENIORITIES) {
      expect(APOLLO_SENIORITY[seniority].length).toBeGreaterThan(0);
    }
  });

  it('builds a company search with country names, "min,max" ranges and keyword tags', () => {
    const { body, ignored } = toApolloCompanySearch(
      query({
        industries: ['Software', 'Fintech'],
        countries: ['US', 'GB'],
        excludeCountries: ['DE'],
        employeeRanges: ['11-50', '10001+'],
        keywords: [' Payroll ', ''],
        excludeIndustries: ['Financial services'],
      }),
      250,
    );
    expect(body).toEqual({
      page: 1,
      per_page: 100,
      organization_locations: ['United States', 'United Kingdom'],
      organization_not_locations: ['Germany'],
      organization_num_employees_ranges: ['11,50', '10001,1000000'],
      // "financial services" is both wanted (Fintech) and excluded: excluded wins.
      q_organization_keyword_tags: ['computer software', 'fintech', 'payroll'],
      q_not_organization_keyword_tags: ['financial services'],
    });
    expect(ignored).toEqual([]);
    expect(hasCompanyFilter(body)).toBe(true);
  });

  it('spans revenue ranges, open-ended when 1B+ is included', () => {
    expect(
      toApolloCompanySearch(query({ revenueRanges: ['1M-10M', '50M-100M'] }), 10).body
        .revenue_range,
    ).toEqual({ min: 1_000_000, max: 100_000_000 });
    expect(
      toApolloCompanySearch(query({ revenueRanges: ['<1M', '1B+'] }), 10).body.revenue_range,
    ).toEqual({});
  });

  it('reports technologies as ignored and spots an unfiltered search', () => {
    const { body, ignored } = toApolloCompanySearch(query({ technologies: ['HubSpot'] }), 0);
    expect(body).toEqual({ page: 1, per_page: 1 });
    expect(hasCompanyFilter(body)).toBe(false);
    expect(ignored).toHaveLength(1);
  });

  it('builds persona filters from seniorities and title words', () => {
    expect(
      toApolloPeople({
        seniorities: ['OWNER', 'DIRECTOR'],
        departments: ['Sales'],
        titleKeywords: [' Revenue ', ''],
      }),
    ).toEqual({
      person_seniorities: ['owner', 'founder', 'director', 'head'],
      person_titles: ['Revenue'],
    });
    expect(toApolloPeople({ seniorities: [], departments: [], titleKeywords: [] })).toEqual({});
  });

  it('reads seniority from the title first, then Apollo', () => {
    expect(seniorityOf('Co-Founder & CEO', 'c_suite')).toBe('OWNER');
    expect(seniorityOf('Account Executive', 'senior')).toBe('SENIOR');
    expect(seniorityOf(null, 'unknown')).toBeNull();
  });

  it('maps departments, industries, countries and email statuses', () => {
    expect(departmentOf(['master_unknown', 'master_sales'])).toBe('Sales');
    expect(departmentOf(null)).toBeNull();
    expect(industryOf('Computer Software')).toBe('Software');
    expect(industryOf('software')).toBe('Software');
    expect(industryOf('basket weaving')).toBeNull();
    expect(countryNameOf('fr')).toBe('France');
    expect(countryCodeOf('United States')).toBe('US');
    expect(countryCodeOf('united states of america')).toBe('US');
    expect(countryCodeOf('gb')).toBe('GB');
    expect(countryCodeOf('Atlantis')).toBeNull();
    expect(confidenceOf('verified')).toBe(95);
    expect(confidenceOf('Guessed')).toBe(50);
    expect(confidenceOf('unavailable')).toBeNull();
    expect(confidenceOf(null)).toBeNull();
  });
});
