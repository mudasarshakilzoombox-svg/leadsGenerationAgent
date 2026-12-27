import { DEFAULT_SCORING_WEIGHTS } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import {
  effectiveTier,
  enteredTopTier,
  rangeBounds,
  type ScoringCompany,
  type ScoringContact,
  type ScoringIcp,
  scoreLead,
  tierFor,
  titleMatches,
  weightsOf,
} from './index.js';

const icp = (patch: Partial<ScoringIcp> = {}): ScoringIcp => ({
  id: 'icp-1',
  version: 1,
  firmographics: {
    industries: ['Software'],
    employeeRanges: ['11-50', '51-200'],
    revenueRanges: [],
    countries: ['US'],
    technologies: [],
    keywords: [],
  },
  exclusions: { industries: [], countries: [], domains: [] },
  personas: [
    {
      id: 'seg-ops',
      name: 'Operations leader',
      titleKeywords: ['Head of Ops', 'Operations'],
      seniorities: ['DIRECTOR', 'VP'],
      departments: ['Operations'],
    },
  ],
  weights: { ...DEFAULT_SCORING_WEIGHTS },
  ...patch,
});

const company = (patch: Partial<ScoringCompany> = {}): ScoringCompany => ({
  domain: 'brightdesk.test',
  industry: 'Software',
  subIndustry: null,
  employeeCount: 40,
  employeeRange: '11-50',
  revenueRange: null,
  hqCountry: 'US',
  technologies: [],
  keywords: [],
  ...patch,
});

const contact = (patch: Partial<ScoringContact> = {}): ScoringContact => ({
  title: 'Head of Ops',
  seniority: 'DIRECTOR',
  department: 'Operations',
  emailStatus: 'VALID',
  hasEmail: true,
  linkedinUrl: 'https://www.linkedin.com/in/someone',
  country: 'US',
  ...patch,
});

const texts = (r: ReturnType<typeof scoreLead>) => r.breakdown.reasons.map((x) => x.text);

describe('lead scorer v1 (SCO-01, SCO-02, ADR-0052)', () => {
  it('scores a perfect match 100 / A with the PRD reasons', () => {
    const r = scoreLead(company(), contact(), icp());
    expect(r.score).toBe(100);
    expect(r.tier).toBe('A');
    expect(r.segmentId).toBe('seg-ops');
    expect(r.breakdown).toMatchObject({ fit: 100, persona: 100, dataQuality: 100 });
    expect(texts(r)).toEqual(
      expect.arrayContaining([
        'Industry matches: Software',
        'Company size 40 within 11–50',
        "Title 'Head of Ops' matches persona 'Operations leader'",
        'Email verified',
      ]),
    );
  });

  it('weighs the three parts and gives every part a reason', () => {
    const r = scoreLead(
      company({ industry: 'Retail', employeeCount: 300, employeeRange: null, hqCountry: 'GB' }),
      contact({
        title: 'Store Manager',
        seniority: 'MANAGER',
        department: null,
        emailStatus: 'UNVERIFIED',
        linkedinUrl: null,
        country: 'GB',
      }),
      icp(),
    );
    // fit 0, persona 7.5 (department unknown), quality 60 → 0×.5 + 7.5×.3 + 60×.2 = 14.25
    expect(r.breakdown).toMatchObject({ fit: 0, persona: 8, dataQuality: 60 });
    expect(r.score).toBe(14);
    expect(r.tier).toBe('D');
    expect(r.segmentId).toBeNull();
    expect(texts(r)).toEqual(
      expect.arrayContaining([
        'Industry Retail is not in the ICP',
        'Company size 300 outside 11–50, 51–200',
        'Country GB is not targeted',
        "Title 'Store Manager' does not match persona 'Operations leader'",
        'Email not verified yet',
        'No LinkedIn profile',
      ]),
    );
    for (const part of ['fit', 'persona', 'dataQuality'] as const) {
      expect(r.breakdown.reasons.some((x) => x.component === part)).toBe(true);
    }
  });

  it('gives half credit for unknown company values', () => {
    const r = scoreLead(null, contact({ country: null }), icp());
    expect(r.breakdown.fit).toBe(50);
    expect(texts(r)).toEqual(
      expect.arrayContaining(['Industry unknown', 'Company size unknown', 'Country unknown']),
    );
  });

  it('uses the employee range when there is no count', () => {
    const r = scoreLead(
      company({ employeeCount: null, employeeRange: '51-200' }),
      contact(),
      icp(),
    );
    expect(texts(r)).toContain('Company size 51–200 matches');
  });

  it('gives fit 0 for an excluded industry, country or domain', () => {
    const ex = (e: Partial<ScoringIcp['exclusions']>) =>
      icp({ exclusions: { industries: [], countries: [], domains: [], ...e } });
    expect(scoreLead(company(), contact(), ex({ industries: ['Software'] })).breakdown.fit).toBe(0);
    expect(scoreLead(company(), contact(), ex({ countries: ['US'] })).breakdown.fit).toBe(0);
    const byDomain = scoreLead(company(), contact(), ex({ domains: ['brightdesk.test'] }));
    expect(byDomain.breakdown.fit).toBe(0);
    expect(texts(byDomain)).toContain('Domain excluded: brightdesk.test');
  });

  it('is neutral when the ICP sets no company criteria or no personas', () => {
    const r = scoreLead(
      company(),
      contact(),
      icp({
        firmographics: {
          industries: [],
          employeeRanges: [],
          revenueRanges: [],
          countries: [],
          technologies: [],
          keywords: [],
        },
        personas: [],
      }),
    );
    expect(r.breakdown.fit).toBe(50);
    expect(r.breakdown.persona).toBe(50);
    expect(texts(r)).toEqual(
      expect.arrayContaining(['ICP sets no company criteria', 'ICP has no personas']),
    );
  });

  it('matches technologies and keywords', () => {
    const withTech = icp({
      firmographics: { ...icp().firmographics, technologies: ['HubSpot'] },
    });
    expect(texts(scoreLead(company({ technologies: ['hubspot'] }), contact(), withTech))).toContain(
      'Uses or mentions HubSpot',
    );
    expect(texts(scoreLead(company(), contact(), withTech))).toContain('Technologies unknown');
  });

  it('picks the best persona (the first one on a tie)', () => {
    const personas = [
      { id: 'a', name: 'Finance', titleKeywords: ['CFO'], seniorities: [], departments: [] },
      { id: 'b', name: 'Ops', titleKeywords: ['Ops'], seniorities: [], departments: [] },
    ];
    expect(scoreLead(company(), contact(), icp({ personas })).segmentId).toBe('b');
    const tie = scoreLead(company(), contact({ title: 'Designer' }), icp({ personas }));
    expect(tie.segmentId).toBeNull();
    expect(texts(tie)).toContain("Title 'Designer' does not match persona 'Finance'");
  });

  it('applies the per-ICP weights', () => {
    const r = scoreLead(
      company({ industry: 'Retail', hqCountry: 'GB', employeeCount: 5000 }),
      contact({ country: 'GB' }),
      icp({ weights: { fit: 0, persona: 50, dataQuality: 50 } }),
    );
    expect(r.breakdown.fit).toBe(0);
    expect(r.score).toBe(100);
  });

  it('scores the email status', () => {
    const quality = (patch: Partial<ScoringContact>) =>
      scoreLead(company(), contact(patch), icp()).breakdown.dataQuality;
    expect(quality({ emailStatus: 'VALID' })).toBe(100);
    expect(quality({ emailStatus: 'CATCH_ALL' })).toBe(80);
    expect(quality({ emailStatus: 'ROLE' })).toBe(60);
    expect(quality({ emailStatus: 'INVALID' })).toBe(50);
    expect(quality({ hasEmail: false, emailStatus: 'UNVERIFIED' })).toBe(50);
  });

  it('is deterministic: same inputs, same hash; any change, a new hash', () => {
    const a = scoreLead(company(), contact(), icp());
    const b = scoreLead(company(), contact(), icp());
    expect(a.breakdown.inputHash).toBe(b.breakdown.inputHash);
    expect(
      scoreLead(company(), contact({ emailStatus: 'INVALID' }), icp()).breakdown.inputHash,
    ).not.toBe(a.breakdown.inputHash);
    expect(scoreLead(company(), contact(), icp({ version: 2 })).breakdown.inputHash).not.toBe(
      a.breakdown.inputHash,
    );
  });
});

describe('tiers, weights and helpers', () => {
  it('uses the PRD tier boundaries', () => {
    expect([39, 40, 59, 60, 79, 80, 0, 100].map(tierFor)).toEqual([
      'D',
      'C',
      'C',
      'B',
      'B',
      'A',
      'D',
      'A',
    ]);
  });

  it('lets an override win and detects entering A or B', () => {
    expect(effectiveTier('D', 'A')).toBe('A');
    expect(effectiveTier('C', null)).toBe('C');
    expect(enteredTopTier(null, 'B')).toBe(true);
    expect(enteredTopTier('C', 'A')).toBe(true);
    expect(enteredTopTier('B', 'A')).toBe(false);
    expect(enteredTopTier('A', 'C')).toBe(false);
  });

  it('reads stored weights, falling back to the defaults', () => {
    expect(weightsOf({})).toEqual(DEFAULT_SCORING_WEIGHTS);
    expect(weightsOf({ fit: 60, persona: 20, dataQuality: 20 })).toEqual({
      fit: 60,
      persona: 20,
      dataQuality: 20,
    });
    expect(weightsOf({ fit: 60, persona: 60, dataQuality: 20 })).toEqual(DEFAULT_SCORING_WEIGHTS);
    expect(weightsOf(null)).toEqual(DEFAULT_SCORING_WEIGHTS);
  });

  it('matches title keywords as whole words', () => {
    expect(titleMatches('Head of Ops', 'ops')).toBe(true);
    expect(titleMatches('VP, Operations', 'Operations')).toBe(true);
    expect(titleMatches('Shops manager', 'ops')).toBe(false);
    expect(rangeBounds('10001+')).toEqual([10001, Number.POSITIVE_INFINITY]);
    expect(rangeBounds('11-50')).toEqual([11, 50]);
  });
});
