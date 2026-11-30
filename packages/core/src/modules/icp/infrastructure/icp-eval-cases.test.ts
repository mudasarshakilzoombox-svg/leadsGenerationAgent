import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EVAL_DIR } from '../../../platform/ai/eval/run-eval.js';
import { icpGenerateV1 } from '../../../platform/ai/prompts/icp-generate/v1.js';
import { loadSiteSpecs, toJsonl } from '../../business-profile/index.js';
import { buildIcpEvalCases } from './icp-eval-cases.js';

describe('icp.generate golden set (05 §11)', () => {
  const cases = buildIcpEvalCases(loadSiteSpecs());

  it('has at least 15 valid cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(15);
    for (const c of cases)
      expect(icpGenerateV1.contextSchema.safeParse(c.context).success, c.id).toBe(true);
  });

  it('cases.jsonl is up to date with the fixture sites (pnpm --filter @lga/core ai:eval:cases)', () => {
    const committed = readFileSync(path.join(EVAL_DIR, 'icp.generate', 'cases.jsonl'), 'utf8');
    expect(committed.replace(/\r\n/g, '\n')).toBe(toJsonl(cases));
  });
});
