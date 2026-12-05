import { describe, expect, it } from 'vitest';
import {
  decideCompany,
  decideFindEmail,
  type FindableContact,
  type Firmographics,
  fillBlanks,
  provenanceValues,
  researchCreditKey,
  researchExpiry,
  researchIsFresh,
} from './index.js';

const DAY = 86_400_000;
const now = new Date('2026-12-04T10:00:00Z');

const findable = (patch: Partial<FindableContact> = {}): FindableContact => ({
  email: null,
  firstName: 'Maya',
  lastName: 'Chen',
  status: 'ACTIVE',
  deletedAt: null,
  emailSearchRequestedAt: null,
  companyDomain: 'northwind.test',
  ...patch,
});

const empty: Firmographics = {
  industry: null,
  employeeRange: null,
  employeeCount: null,
  hqCountry: null,
  hqRegion: null,
  hqCity: null,
  description: null,
  foundedYear: null,
  technologies: [],
};

describe('find email rules (ENR-01)', () => {
  it('needs both names, the company domain and no address yet', () => {
    expect(decideFindEmail(findable())).toBeNull();
    expect(decideFindEmail(findable({ email: 'x@y.test' }))).toBe('HAS_EMAIL');
    expect(decideFindEmail(findable({ lastName: ' ' }))).toBe('MISSING_NAME');
    expect(decideFindEmail(findable({ firstName: null }))).toBe('MISSING_NAME');
    expect(decideFindEmail(findable({ companyDomain: null }))).toBe('NO_DOMAIN');
    expect(decideFindEmail(findable({ emailSearchRequestedAt: now }))).toBe('PENDING');
    expect(decideFindEmail(findable({ deletedAt: now }))).toBe('DELETED');
    expect(decideFindEmail(findable({ status: 'DO_NOT_CONTACT' }))).toBe('EXCLUDED');
    // Gate 2 F3: a contact of an excluded company is never sent to the finder.
    expect(decideFindEmail(findable({ companyStatus: 'EXCLUDED' }))).toBe('EXCLUDED');
    expect(decideFindEmail(findable({ companyStatus: 'DO_NOT_CONTACT' }))).toBe('EXCLUDED');
    expect(decideFindEmail(findable({ companyStatus: 'ACTIVE' }))).toBeNull();
  });

  it('company requests skip deleted, excluded and pending companies', () => {
    const base = { status: 'ACTIVE', deletedAt: null, requestedAt: null };
    expect(decideCompany(base)).toBeNull();
    expect(decideCompany({ ...base, deletedAt: now })).toBe('DELETED');
    expect(decideCompany({ ...base, status: 'DO_NOT_CONTACT' })).toBe('EXCLUDED');
    expect(decideCompany({ ...base, requestedAt: now })).toBe('PENDING');
  });
});

describe('company enrichment (ENR-03 AC1)', () => {
  it('fills only empty fields and never overwrites a value', () => {
    const current: Firmographics = { ...empty, industry: 'Retail', hqCity: '' };
    const found: Firmographics = {
      ...empty,
      industry: 'Software',
      employeeRange: '51-200',
      hqCity: 'Austin',
      technologies: ['HubSpot'],
    };
    expect(fillBlanks(current, found)).toEqual({
      employeeRange: '51-200',
      hqCity: 'Austin',
      technologies: ['HubSpot'],
    });
    expect(fillBlanks({ ...empty, technologies: ['Stripe'] }, found).technologies).toBeUndefined();
    expect(fillBlanks(found, found)).toEqual({});
  });

  it('records provenance values as text', () => {
    expect(provenanceValues({ employeeCount: 120, technologies: ['A', 'B'] })).toEqual({
      employeeCount: '120',
      technologies: 'A,B',
    });
  });
});

describe('homepage facts cache (ENR-04 basic, PRD §8.4)', () => {
  it('expires facts after 90 days and keys the charge by company and month', () => {
    expect(researchExpiry(now).getTime() - now.getTime()).toBe(90 * DAY);
    expect(researchCreditKey('co1', now)).toBe('research:co1:202612');
  });

  it('is fresh with unexpired facts, or a recent "nothing found"; failed reads can be retried', () => {
    const at = (days: number) => new Date(now.getTime() - days * DAY);
    expect(
      researchIsFresh({ researchOutcome: 'FOUND', researchedAt: at(10), unexpiredFacts: 2 }, now),
    ).toBe(true);
    expect(
      researchIsFresh({ researchOutcome: 'NONE', researchedAt: at(89), unexpiredFacts: 0 }, now),
    ).toBe(true);
    expect(
      researchIsFresh({ researchOutcome: 'NONE', researchedAt: at(91), unexpiredFacts: 0 }, now),
    ).toBe(false);
    expect(
      researchIsFresh(
        { researchOutcome: 'UNREACHABLE', researchedAt: at(1), unexpiredFacts: 0 },
        now,
      ),
    ).toBe(false);
    expect(
      researchIsFresh({ researchOutcome: 'FOUND', researchedAt: at(1), unexpiredFacts: 0 }, now),
    ).toBe(false);
    expect(
      researchIsFresh({ researchOutcome: null, researchedAt: null, unexpiredFacts: 0 }, now),
    ).toBe(false);
  });
});
