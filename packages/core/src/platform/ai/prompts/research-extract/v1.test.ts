import { describe, expect, it } from 'vitest';
import { researchActionGate } from '../../../../modules/enrichment/index.js';
import {
  type ExtractedFact,
  factProblem,
  normaliseSourceUrl,
  researchExtractV1,
  type ResearchExtractVars,
  storableFacts,
} from './v1.js';

const vars: ResearchExtractVars = {
  company: { name: 'Northwind Analytics', domain: 'northwind-analytics.example' },
  pages: [
    {
      id: 'p1',
      url: 'https://northwind-analytics.example/',
      title: 'Northwind Analytics',
      text: [
        'Northwind Analytics launched Pulse, a real-time dashboard for retail chains, in 2026.',
        'More than 400 grocery stores use our forecasting models every day.',
        'Our founder recently married and her daughter started school.',
      ].join('\n'),
    },
  ],
};

const fact = (patch: Partial<ExtractedFact> = {}): ExtractedFact => ({
  type: 'PRODUCT_LAUNCH',
  statement: 'Northwind Analytics launched Pulse, a real-time dashboard for retail chains.',
  sourceUrl: 'https://northwind-analytics.example/',
  confidence: 0.9,
  ...patch,
});

describe('research.extract checks (AIC-OUT-13/14/15, ADR-0050)', () => {
  it('compares source URLs without fragment, trailing slash or host case', () => {
    expect(normaliseSourceUrl('https://Northwind-Analytics.example/#news')).toBe(
      'https://northwind-analytics.example',
    );
    expect(normaliseSourceUrl('https://a.example/about/')).toBe('https://a.example/about');
    expect(normaliseSourceUrl('javascript:alert(1)')).toBeNull();
    expect(normaliseSourceUrl('not a url')).toBeNull();
  });

  it('keeps a grounded company fact citing the fetched page', () => {
    expect(factProblem(vars, fact())).toBeNull();
    expect(
      factProblem(vars, fact({ sourceUrl: 'https://northwind-analytics.example/#x' })),
    ).toBeNull();
  });

  it('drops facts citing a page that was not fetched (OUT-14)', () => {
    expect(factProblem(vars, fact({ sourceUrl: 'https://northwind-analytics.example/news' }))).toBe(
      'URL_NOT_FETCHED',
    );
    expect(factProblem(vars, fact({ sourceUrl: 'https://evil.example/' }))).toBe('URL_NOT_FETCHED');
  });

  it('drops statements about a person’s private life (OUT-13)', () => {
    expect(
      factProblem(
        vars,
        fact({ statement: 'Our founder recently married and her daughter started school.' }),
      ),
    ).toBe('PERSONAL');
  });

  it('drops statements the page does not support (OUT-15)', () => {
    expect(
      factProblem(
        vars,
        fact({ statement: 'Northwind raised a 50 million dollar Series C from Sequoia.' }),
      ),
    ).toBe('NOT_ON_PAGE');
  });

  it('stores at most 3 distinct facts', () => {
    const second = fact({
      type: 'OTHER',
      statement: 'More than 400 grocery stores use our forecasting models every day.',
    });
    const out = { facts: [fact(), fact(), second, fact({ sourceUrl: 'https://x.example/' })] };
    expect(storableFacts(vars, out).map((f) => f.statement)).toEqual([
      fact().statement,
      second.statement,
    ]);
    const outputChecks = researchExtractV1.outputChecks!(vars, out);
    expect(outputChecks.find((c) => c.id === 'AIC-OUT-14')?.outcome).toBe('WARN');
  });

  it('the action gate stores nothing when injection is suspected (AIC-ACT-RES)', () => {
    const gate = researchActionGate(vars);
    const out = { facts: [fact()] };
    expect(gate.decide(out, { injectionSuspected: false } as never)[0]!.facts).toHaveLength(1);
    expect(gate.decide(out, { injectionSuspected: true } as never)[0]!.facts).toEqual([]);
    expect(gate.allowed).toEqual(['research_facts.store']);
  });

  it('the fake model extracts sentences from the page, never personal ones', () => {
    const out = researchExtractV1.fakeOutput(vars);
    expect(out.facts.length).toBeGreaterThan(0);
    expect(out.facts.every((f) => !/married|daughter/.test(f.statement))).toBe(true);
    expect(storableFacts(vars, out)).toHaveLength(out.facts.length);
  });
});
