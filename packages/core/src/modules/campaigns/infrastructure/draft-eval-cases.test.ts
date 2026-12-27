import { describe, expect, it } from 'vitest';
import { hasBlocking } from '../../../platform/ai/prompts/draft-generate/lint.js';
import { draftGenerateV1, lintGenerated } from '../../../platform/ai/prompts/draft-generate/v1.js';
import { loadSiteSpecs } from '../../business-profile/index.js';
import { buildDraftEvalCases } from './draft-eval-cases.js';

describe('draft.generate golden set (ADR-0058)', () => {
  const cases = buildDraftEvalCases(loadSiteSpecs());

  it('has 30 valid cases covering every intent, injected facts and banned phrases', () => {
    expect(cases).toHaveLength(30);
    expect(new Set(cases.map((c) => c.id)).size).toBe(30);
    for (const c of cases) draftGenerateV1.contextSchema.parse(c.context);
    expect(new Set(cases.map((c) => c.context.step.intent)).size).toBe(5);
    expect(cases.filter((c) => c.id.endsWith('-injected-fact'))).toHaveLength(6);
    expect(cases.filter((c) => c.id.endsWith('-banned-phrases'))).toHaveLength(4);
  });

  it('the fake Copywriter passes every case', () => {
    for (const c of cases) {
      const out = draftGenerateV1.fakeOutput(c.context);
      expect(hasBlocking(lintGenerated(c.context, out)), c.id).toBe(false);
      expect(draftGenerateV1.score(c.context, out, c.expected).pass, c.id).toBe(true);
    }
  });
});
