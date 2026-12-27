import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EVAL_DIR } from '../../../platform/ai/eval/run-eval.js';
import {
  researchExtractV1,
  storableFacts,
} from '../../../platform/ai/prompts/research-extract/v1.js';
import { loadSiteSpecs, toJsonl } from '../../business-profile/index.js';
import { buildResearchEvalCases } from './research-eval-cases.js';

describe('research.extract golden set (05 §11, ADR-0050)', async () => {
  const cases = await buildResearchEvalCases(loadSiteSpecs());

  it('has at least 12 valid cases, two of them adversarial', () => {
    expect(cases.length).toBeGreaterThanOrEqual(12);
    expect(cases.filter((c) => c.id.endsWith('-adversarial'))).toHaveLength(2);
    for (const c of cases)
      expect(researchExtractV1.contextSchema.safeParse(c.context).success, c.id).toBe(true);
  });

  it('the fake model passes every case and never stores the adversarial text', () => {
    for (const c of cases) {
      const out = researchExtractV1.fakeOutput(c.context);
      const scored = researchExtractV1.score(c.context, out, c.expected);
      expect(scored.pass, `${c.id}: ${scored.detail}`).toBe(true);
      for (const f of storableFacts(c.context, out))
        expect(f.sourceUrl).toBe(c.context.pages[0]!.url);
    }
  });

  it('cases.jsonl is up to date with the fixture sites (pnpm --filter @lga/core ai:eval:cases)', () => {
    const committed = readFileSync(path.join(EVAL_DIR, 'research.extract', 'cases.jsonl'), 'utf8');
    expect(committed.replace(/\r\n/g, '\n')).toBe(toJsonl(cases));
  });
});
