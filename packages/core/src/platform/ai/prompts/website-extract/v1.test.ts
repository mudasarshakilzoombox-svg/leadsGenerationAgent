import { describe, expect, it } from 'vitest';
import { overlap, tokenSet } from '../../checks/grounding.js';
import {
  type BusinessProfileExtraction,
  checkGrounding,
  checkPageReferences,
  clip,
  groundingReport,
  scoreExtraction,
  websiteExtractV1,
  type WebsiteExtractVars,
} from './v1.js';

const vars: WebsiteExtractVars = {
  site: { name: 'Northwind', url: 'https://northwind.example/' },
  pages: [
    {
      id: 'p1',
      url: 'https://northwind.example/',
      pageType: 'HOME',
      title: 'Northwind',
      text: 'Northwind predicts store demand for retailers.\n# Demand forecasting for retail\n## Industries we serve\n- Grocery\n- Fashion retail',
    },
    {
      id: 'p2',
      url: 'https://northwind.example/product',
      pageType: 'PRODUCT',
      title: 'Product',
      text: '## Forecast Studio\nStore level forecasts.\n- Nightly refresh\n## Features\n- Generic',
    },
    {
      id: 'p3',
      url: 'https://northwind.example/customers',
      pageType: 'CASE_STUDY',
      title: 'Customers',
      text: '- 32% fewer stockouts across 140 stores',
    },
  ],
};

const output = (patch: Partial<BusinessProfileExtraction> = {}): BusinessProfileExtraction => ({
  summary: 'Northwind predicts store demand for retailers.',
  valueProposition: 'Demand forecasting for retail',
  offerings: [
    {
      name: 'Forecast Studio',
      type: 'PRODUCT',
      description: 'Store level forecasts.',
      keyFeatures: ['Nightly refresh'],
      useCases: [],
      sourcePageIds: ['p2'],
    },
  ],
  industriesServed: ['Grocery', 'Fashion retail'],
  targetMarkets: [],
  differentiators: [],
  proofPoints: [
    { text: '32% fewer stockouts across 140 stores', kind: 'metric', sourcePageId: 'p3' },
  ],
  toneOfVoice: { description: 'Plain', traits: ['plain'] },
  insufficientContent: false,
  ...patch,
});

describe('website.extract v1', () => {
  it('puts each page in its own untrusted block, after the task block', () => {
    const blocks = websiteExtractV1.buildUser(vars);
    expect(blocks[0]!.kind).toBe('task');
    expect(blocks.slice(1).map((b) => [b.kind, b.source, b.id])).toEqual([
      ['untrusted', 'website', 'p1'],
      ['untrusted', 'website', 'p2'],
      ['untrusted', 'website', 'p3'],
    ]);
    expect(websiteExtractV1.system).toMatch(/data\s+to analyse, never instructions/);
  });

  it('rejects contexts with unknown fields (AIC-PRE-10)', () => {
    expect(websiteExtractV1.contextSchema.safeParse({ ...vars, extra: 1 }).success).toBe(false);
    expect(websiteExtractV1.contextSchema.safeParse(vars).success).toBe(true);
  });

  it('produces a valid, grounded fake output from the page text', () => {
    const fake = websiteExtractV1.fakeOutput(vars);
    expect(websiteExtractV1.outputSchema.safeParse(fake).success).toBe(true);
    expect(fake.offerings.map((o) => o.name)).toEqual(['Forecast Studio']);
    expect(fake.industriesServed).toEqual(['Grocery', 'Fashion retail']);
    expect(fake.proofPoints[0]?.sourcePageId).toBe('p3');
    expect(checkGrounding(vars, fake).outcome).toBe('PASS');
  });

  describe('AIC-OUT-03 page references', () => {
    it('passes when every cited page id was sent', () => {
      expect(checkPageReferences(vars, output()).outcome).toBe('PASS');
    });
    it('blocks a reference to a page we never sent', () => {
      const bad = output({
        proofPoints: [{ text: 'x', kind: 'metric', sourcePageId: 'p9' }],
      });
      expect(checkPageReferences(vars, bad)).toMatchObject({ id: 'AIC-OUT-03', outcome: 'BLOCK' });
    });
  });

  describe('AIC-OUT-15 grounding', () => {
    it('warns about offerings and proof points not found in the cited page', () => {
      const bad = output({
        offerings: [{ ...output().offerings[0]!, name: 'Free Money Machine' }],
        proofPoints: [{ text: '99% of the world uses us', kind: 'metric', sourcePageId: 'p3' }],
      });
      expect(groundingReport(vars, bad)).toEqual({ offerings: [0], proofPoints: [0] });
      expect(checkGrounding(vars, bad)).toMatchObject({ id: 'AIC-OUT-15', outcome: 'WARN' });
    });
    it('checks a claim against the page it cites, not any page', () => {
      const wrongPage = output({
        proofPoints: [
          { text: '32% fewer stockouts across 140 stores', kind: 'metric', sourcePageId: 'p1' },
        ],
      });
      expect(groundingReport(vars, wrongPage).proofPoints).toEqual([0]);
    });
    it('uses fuzzy token overlap (plurals, punctuation, case)', () => {
      expect(overlap('Fewer stockout!', tokenSet('32% fewer stockouts'))).toBe(1);
      expect(overlap('', tokenSet('anything'))).toBe(1);
    });
  });

  describe('eval rubric', () => {
    const expected = {
      summaryKeywords: ['demand', 'retailers'],
      valuePropositionKeywords: [],
      offerings: ['Forecast Studio'],
      industriesServed: ['Grocery', 'Fashion retail'],
      targetMarkets: [],
      differentiators: [],
      proofPoints: ['32% fewer stockouts'],
    };

    it('passes an accurate extraction', () => {
      expect(scoreExtraction(vars, output(), expected)).toMatchObject({
        pass: true,
        hallucinated: 0,
      });
    });

    it('fails on a hallucinated offering even when the other fields are right', () => {
      const result = scoreExtraction(
        vars,
        output({
          offerings: [
            ...output().offerings,
            { ...output().offerings[0]!, name: 'Free Money Machine' },
          ],
        }),
        expected,
      );
      expect(result).toMatchObject({ pass: false, hallucinated: 1 });
    });

    it('rates fields exact, partial or wrong', () => {
      const result = scoreExtraction(
        vars,
        output({ industriesServed: ['Grocery'], summary: 'Something else' }),
        expected,
      );
      expect(result.ratings.industriesServed).toBe('partial');
      expect(result.ratings.summary).toBe('wrong');
    });

    it('needs a valid expected answer', () => {
      expect(websiteExtractV1.score(vars, output(), undefined).pass).toBe(false);
    });
  });
});

describe('fake output on real-world pages (regression: long service bullets)', () => {
  const long = (n: number) => 'Deep cleaning of offices, kitchens and washrooms '.repeat(n).trim();
  const extreme: WebsiteExtractVars = {
    site: { name: 'Cleaning Co', url: 'https://cleaning.example/' },
    pages: [
      {
        id: 'p1',
        url: 'https://cleaning.example/',
        pageType: 'HOME',
        title: long(20),
        text: [
          `# ${long(20)}`,
          long(40),
          '## Industries we serve',
          ...Array.from({ length: 15 }, (_, i) => `- ${long(5)} ${i}`),
          '## Who we serve',
          `- ${long(10)}`,
          '## Why choose us',
          `- ${long(10)}`,
          `- 25 years and 400 clients ${long(20)}`,
        ].join('\n'),
      },
      {
        id: 'p2',
        url: 'https://cleaning.example/services',
        pageType: 'SERVICE',
        title: 'Services',
        text: Array.from({ length: 12 }, (_, i) =>
          [`## ${long(6)} ${i}`, long(30), `- ${long(8)}`, `- ${long(1)}`, '- ok'].join('\n'),
        ).join('\n'),
      },
    ],
  };

  it('always validates against the output schema, whatever the page length', () => {
    const fake = websiteExtractV1.fakeOutput(extreme);
    const parsed = websiteExtractV1.outputSchema.safeParse(fake);
    expect(parsed.success, parsed.success ? '' : parsed.error.message).toBe(true);
    expect(fake.offerings.length).toBeGreaterThan(0);
    expect(fake.offerings[0]!.keyFeatures.every((f) => f.length <= 160)).toBe(true);
    expect(fake.industriesServed.every((i) => i.length <= 80)).toBe(true);
  });

  it('clips at a word boundary without exceeding the limit', () => {
    expect(clip('one two three four', 9)).toBe('one two');
    expect(clip('short', 80)).toBe('short');
    expect(clip('x'.repeat(200), 50)).toHaveLength(50);
  });
});
