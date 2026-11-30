// Regenerates the website.extract golden set from the fixture sites (ADR-0041):
//   pnpm --filter @lga/core ai:eval:cases
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildWebsiteEvalCases, toJsonl } from '../../../modules/business-profile/index.js';
import { EVAL_DIR } from './run-eval.js';

const cases = await buildWebsiteEvalCases();
const dir = path.join(EVAL_DIR, 'website.extract');
mkdirSync(dir, { recursive: true });
writeFileSync(path.join(dir, 'cases.jsonl'), toJsonl(cases));
process.stdout.write(`website.extract: ${cases.length} cases written to ${dir}\n`);
