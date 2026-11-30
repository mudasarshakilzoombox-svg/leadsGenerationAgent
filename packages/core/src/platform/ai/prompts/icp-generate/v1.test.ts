import { describe, expect, it } from 'vitest';
import { checkUserInstructions } from '../../checks/checks.js';
import {
  normaliseCountry,
  normaliseDepartment,
  normaliseEmployeeRange,
  normaliseIndustry,
  normaliseSeniority,
} from './normalise.js';
import {
  checkOfferingReferences,
  checkVocabulary,
  icpGenerateV1,
  type IcpGenerateVars,
  type IcpProposals,
  normaliseProposal,
  scoreProposals,
} from './v1.js';

const OFFERING = '00000000-0000-4000-8000-000001000001';
const vars: IcpGenerateVars = {
  profile: {
    name: 'Northwind Analytics',
    summary: 'Demand forecasting software for multi-store retailers that cuts stockouts.',
    valueProposition: 'Demand forecasting for multi-store retail',
    industriesServed: ['Fashion retail', 'Grocery', 'Home goods'],
    targetMarkets: ['Merchandise planners', 'Supply chain leaders'],
    differentiators: ['Store-level forecasts refreshed nightly'],
  },
  offerings: [{ id: OFFERING, name: 'Forecast Studio', type: 'PRODUCT', description: null }],
  hints: {
    bestCustomers: [],
    dealSize: null,
    countries: ['GB'],
    excludeCompanies: ['rival.example'],
    notes: null,
  },
};

const proposal = (
  over: Partial<IcpProposals['icps'][number]> = {},
): IcpProposals['icps'][number] => ({
  name: 'UK grocery chains',
  rationale:
    'Grocery chains lose margin to stockouts and waste; store-level forecasts fix both quickly.',
  offeringIds: [OFFERING],
  firmographics: {
    industries: ['Grocery', 'retail', 'Space mining'],
    employeeRanges: ['200-1,000 employees'],
    countries: ['UK', 'Narnia'],
    technologies: ['SAP'],
    keywords: ['supermarket'],
  },
  exclusions: {
    industries: [],
    countries: [],
    domains: ['https://www.rival.example/about', 'not a domain'],
  },
  painPoints: ['Stockouts', 'Waste'],
  buyingTriggers: ['New supply chain director'],
  personas: [
    {
      name: 'Head of Planning',
      titleKeywords: ['Head of Planning', 'Demand Planner'],
      seniorities: ['Director', 'head', 'wizard'],
      departments: ['Supply chain', 'Ops'],
      painPoints: ['Manual spreadsheets'],
      goals: ['Fewer stockouts'],
    },
  ],
  ...over,
});

describe('taxonomy normalisation (AIC-OUT-16)', () => {
  it('maps industries exactly, by alias and by token overlap; drops unknowns', () => {
    expect(normaliseIndustry('software')).toBe('Software');
    expect(normaliseIndustry('SaaS')).toBe('Software');
    expect(normaliseIndustry('Grocery')).toBe('Retail');
    expect(normaliseIndustry('Commercial real estate')).toBe('Real estate');
    expect(normaliseIndustry('Space mining')).toBe('Mining and metals');
    expect(normaliseIndustry('Underwater basket weaving')).toBeNull();
  });
  it('maps size phrases onto every overlapping bucket', () => {
    expect(normaliseEmployeeRange('51-200')).toEqual(['51-200']);
    expect(normaliseEmployeeRange('200-1,000 employees')).toEqual([
      '51-200',
      '201-500',
      '501-1000',
    ]);
    expect(normaliseEmployeeRange('5000+')).toEqual(['1001-5000', '5001-10000', '10001+']);
    expect(normaliseEmployeeRange('small')).toEqual([]);
  });
  it('maps countries, seniorities and departments', () => {
    expect(normaliseCountry('UK')).toBe('GB');
    expect(normaliseCountry('de')).toBe('DE');
    expect(normaliseCountry('Narnia')).toBeNull();
    expect(normaliseSeniority('Director')).toBe('DIRECTOR');
    expect(normaliseSeniority('c-suite')).toBe('C_LEVEL');
    expect(normaliseDepartment('Ops')).toBe('Operations');
    expect(normaliseDepartment('IT')).toBe('Information technology');
  });
  it('normalises a whole proposal and counts what it dropped', () => {
    const counter = { dropped: 0 };
    const icp = normaliseProposal(proposal(), new Set([OFFERING]), counter);
    expect(icp.firmographics.industries).toEqual(['Retail', 'Mining and metals']);
    expect(icp.firmographics.countries).toEqual(['GB']);
    expect(icp.exclusions.domains).toEqual(['rival.example']);
    expect(icp.personas[0]!.seniorities).toEqual(['DIRECTOR']);
    expect(counter.dropped).toBe(2); // Narnia, wizard
    expect(checkVocabulary(vars, { icps: [proposal()] })).toMatchObject({
      id: 'AIC-OUT-16',
      outcome: 'WARN',
    });
  });
});

describe('icp.generate v1', () => {
  it('blocks offering ids that were not sent (AIC-OUT-03)', () => {
    expect(checkOfferingReferences(vars, { icps: [proposal()] }).outcome).toBe('PASS');
    expect(
      checkOfferingReferences(vars, { icps: [proposal({ offeringIds: ['made-up'] })] }),
    ).toMatchObject({
      id: 'AIC-OUT-03',
      outcome: 'BLOCK',
    });
  });

  it('checks user instructions against the acceptable use policy (AIC-PRE-12)', () => {
    expect(checkUserInstructions('Focus on UK grocers').outcome).toBe('PASS');
    expect(checkUserInstructions(null).outcome).toBe('PASS');
    expect(checkUserInstructions('Write fake reviews from customers').outcome).toBe('BLOCK');
    expect(checkUserInstructions('pretend to be their bank').outcome).toBe('BLOCK');
    expect(checkUserInstructions('x'.repeat(501)).outcome).toBe('BLOCK');
    expect(
      icpGenerateV1.inputChecks?.({
        ...vars,
        hints: { ...vars.hints, notes: 'impersonate Acme' },
      })[0]?.outcome,
    ).toBe('BLOCK');
  });

  it('keeps profile text and hints in separate untrusted blocks', () => {
    const blocks = icpGenerateV1.buildUser(vars);
    expect(blocks.map((b) => [b.kind, b.source])).toEqual([
      ['task', undefined],
      ['untrusted', 'profile'],
      ['untrusted', 'hints'],
    ]);
  });

  it('produces a valid, high-scoring fake output that uses the hint countries', () => {
    const fake = icpGenerateV1.fakeOutput(vars);
    expect(icpGenerateV1.outputSchema.safeParse(fake).success).toBe(true);
    expect(fake.icps[0]!.firmographics.countries).toEqual(['GB']);
    expect(scoreProposals(vars, fake).score).toBeGreaterThanOrEqual(4);
  });

  it('scores vague proposals low (rubric)', () => {
    const vague = proposal({
      rationale: 'Good fit.',
      painPoints: [],
      firmographics: {
        industries: ['Underwater basket weaving'],
        employeeRanges: [],
        countries: [],
        technologies: [],
        keywords: [],
      },
      personas: [
        {
          name: 'Buyer',
          titleKeywords: ['Manager'],
          seniorities: [],
          departments: [],
          painPoints: [],
          goals: [],
        },
      ],
    });
    const result = scoreProposals(vars, { icps: [vague] });
    expect(result.pass).toBe(false);
    expect(scoreProposals(vars, { icps: [] }).pass).toBe(false);
  });
});
