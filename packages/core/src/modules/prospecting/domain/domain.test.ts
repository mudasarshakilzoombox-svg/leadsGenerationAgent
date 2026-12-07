import { DISCOVERY_CONFIRM_THRESHOLD, type IcpDetail } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import {
  buildEstimate,
  canCancelDiscovery,
  canStartDiscovery,
  companySkipReason,
  discoveryPercent,
  estimateContacts,
  fullName,
  isDiscoveryEditable,
  isWebmailDomain,
  matchPersona,
  nameKey,
  planFromIcp,
  selectPersonas,
} from './index.js';

const persona = (id: string, patch: Partial<IcpDetail['personas'][number]> = {}) => ({
  id,
  name: `Persona ${id}`,
  titleKeywords: ['Head of Support'],
  seniorities: ['DIRECTOR' as const],
  departments: ['Customer success' as const],
  painPoints: [],
  goals: [],
  ...patch,
});

const icp: Pick<IcpDetail, 'firmographics' | 'exclusions' | 'personas'> = {
  firmographics: {
    industries: ['Software'],
    employeeRanges: ['51-200'],
    revenueRanges: ['10M-50M'],
    countries: ['US'],
    technologies: ['Zendesk'],
    keywords: ['saas'],
  },
  exclusions: { industries: ['Gaming'], countries: ['RU'], domains: ['rival.com'] },
  personas: [
    persona('p1'),
    persona('p2', {
      titleKeywords: ['VP Sales', 'Head of Support'],
      seniorities: ['VP'],
      departments: ['Sales'],
    }),
  ],
};

describe('search planner (DISC-02 AC1)', () => {
  it('turns the ICP into a plan in our vocabulary, with all personas by default', () => {
    const plan = planFromIcp(icp);
    expect(plan.company).toEqual({
      industries: ['Software'],
      countries: ['US'],
      employeeRanges: ['51-200'],
      revenueRanges: ['10M-50M'],
      technologies: ['Zendesk'],
      keywords: ['saas'],
      excludeIndustries: ['Gaming'],
      excludeCountries: ['RU'],
      excludeDomains: ['rival.com'],
    });
    expect(plan.people).toEqual({
      seniorities: ['DIRECTOR', 'VP'],
      departments: ['Customer success', 'Sales'],
      titleKeywords: ['Head of Support', 'VP Sales'],
    });
    expect(plan.maxCompanies).toBe(50);
    expect(plan.contactsPerCompany).toBe(5);
  });

  it('uses only the chosen personas', () => {
    expect(planFromIcp(icp, ['p2']).people.seniorities).toEqual(['VP']);
    expect(selectPersonas(icp.personas, ['p2']).map((p) => p.id)).toEqual(['p2']);
    expect(selectPersonas(icp.personas, []).map((p) => p.id)).toEqual(['p1', 'p2']);
  });
});

describe('admission (DISC-03 AC2/AC3)', () => {
  it('skips webmail, ICP-excluded and excluded companies before any paid call', () => {
    expect(companySkipReason('gmail.com', [], null)).toBe('webmail');
    expect(companySkipReason('yahoo.co.uk', [], null)).toBe('webmail');
    expect(companySkipReason('eu.rival.com', ['rival.com'], null)).toBe('excluded');
    expect(companySkipReason('acme.com', [], 'DO_NOT_CONTACT')).toBe('company_excluded');
    expect(companySkipReason('acme.com', ['rival.com'], 'ACTIVE')).toBeNull();
    expect(isWebmailDomain('acme-mail.com')).toBe(false);
  });

  it('matches a person to the best-fitting persona', () => {
    const personas = icp.personas;
    expect(
      matchPersona({ title: 'VP Sales EMEA', seniority: 'VP', department: 'Sales' }, personas),
    ).toBe('p2');
    expect(
      matchPersona({ title: 'Director', seniority: 'DIRECTOR', department: null }, personas),
    ).toBe('p1');
    expect(
      matchPersona({ title: 'Engineer', seniority: 'SENIOR', department: null }, personas),
    ).toBeNull();
  });

  it('builds name keys and full names', () => {
    expect(nameKey(' Maya ', 'CHEN')).toBe('maya chen');
    expect(nameKey('Maya', null)).toBeNull();
    expect(fullName('Maya', 'Chen')).toBe('Maya Chen');
    expect(fullName(null, null)).toBeNull();
  });
});

describe('estimate (DISC-02 AC2/AC3)', () => {
  const plan = { ...planFromIcp(icp), maxCompanies: 3, contactsPerCompany: 5 };

  it('caps contacts per company and counts unknown counts at the cap', () => {
    expect(
      estimateContacts(
        [{ personalEmails: 2 }, { personalEmails: 40 }, { personalEmails: null }],
        5,
      ),
    ).toBe(12);
  });

  it('computes companies, contacts, verification credits and provider searches', () => {
    const estimate = buildEstimate({
      plan,
      total: 1284,
      companies: [
        { personalEmails: 2 },
        { personalEmails: 0 },
        { personalEmails: 9 },
        { personalEmails: 9 },
      ],
      providerSearchesRemaining: 22,
      ignored: ['Revenue range'],
      now: new Date('2026-12-02T10:00:00Z'),
    });
    expect(estimate).toEqual({
      companiesMatching: 1284,
      companiesToSearch: 3,
      contacts: 7,
      verificationCredits: 7,
      credentialSource: 'BYOK',
      discoveryCredits: 0,
      providerSearches: 2,
      providerUnit: 'SEARCH',
      providerSearchesRemaining: 22,
      ignored: ['Revenue range'],
      requiresConfirmation: false,
      threshold: DISCOVERY_CONFIRM_THRESHOLD,
      estimatedAt: '2026-12-02T10:00:00.000Z',
    });
  });

  it('on our key, shows the most credits the run can use and hides our quota (ADR-0055)', () => {
    const estimate = buildEstimate({
      plan,
      total: 40,
      companies: [{ personalEmails: 2 }, { personalEmails: 9 }],
      providerSearchesRemaining: 9_999,
      ignored: [],
      now: new Date('2026-12-06T10:00:00Z'),
      credentialSource: 'PLATFORM',
    });
    expect(estimate).toMatchObject({
      credentialSource: 'PLATFORM',
      contacts: 7,
      discoveryCredits: 7,
      providerSearchesRemaining: null,
    });
  });

  it('counts provider credits per contact for per-contact providers such as Apollo (ADR-0056)', () => {
    const estimate = buildEstimate({
      plan,
      total: 40,
      companies: [{ personalEmails: null }, { personalEmails: null }],
      providerSearchesRemaining: null,
      ignored: [],
      now: new Date('2026-12-07T10:00:00Z'),
      providerUnit: 'CREDIT',
    });
    expect(estimate).toMatchObject({
      contacts: 2 * plan.contactsPerCompany,
      providerSearches: 2 * plan.contactsPerCompany,
      providerUnit: 'CREDIT',
      discoveryCredits: 0,
    });
  });

  it('requires confirmation only above the threshold (500 contacts)', () => {
    const many = Array.from({ length: 100 }, () => ({ personalEmails: 25 }));
    const at = buildEstimate({
      plan: { ...plan, maxCompanies: 100, contactsPerCompany: 5 },
      total: 100,
      companies: many,
      providerSearchesRemaining: null,
      ignored: [],
      now: new Date(),
    });
    expect(at.contacts).toBe(500);
    expect(at.requiresConfirmation).toBe(false);
    const above = buildEstimate({
      plan: { ...plan, maxCompanies: 100, contactsPerCompany: 6 },
      total: 100,
      companies: many,
      providerSearchesRemaining: null,
      ignored: [],
      now: new Date(),
    });
    expect(above.contacts).toBe(600);
    expect(above.requiresConfirmation).toBe(true);
  });
});

describe('run state machine', () => {
  it('allows editing before start, starting only once estimated, cancelling until finished', () => {
    expect(isDiscoveryEditable('PLANNED')).toBe(true);
    expect(isDiscoveryEditable('QUEUED')).toBe(false);
    expect(canStartDiscovery('AWAITING_CONFIRMATION')).toBe(true);
    expect(canStartDiscovery('PLANNED')).toBe(false);
    expect(canCancelDiscovery('RUNNING')).toBe(true);
    expect(canCancelDiscovery('COMPLETED')).toBe(false);
    expect(canCancelDiscovery('CANCELED')).toBe(false);
  });

  it('reports progress, 100 only when completed', () => {
    expect(discoveryPercent(0, 0, 'RUNNING')).toBe(0);
    expect(discoveryPercent(5, 10, 'RUNNING')).toBe(50);
    expect(discoveryPercent(10, 10, 'RUNNING')).toBe(99);
    expect(discoveryPercent(3, 10, 'COMPLETED')).toBe(100);
  });
});
