// Regenerates the golden sets built from the fixture sites (ADR-0041, ADR-0042):
//   pnpm --filter @lga/core ai:eval:cases
// website.extract: the sites crawled through the real crawler and cleaner.
// icp.generate: one confirmed profile per site, from its expected extraction.
// research.extract: each site's home page, plus adversarial variants (ADR-0050).
// draft.generate: one draft per site as the sender's business, plus adversarial cases (ADR-0058).
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  buildWebsiteEvalCases,
  loadSiteSpecs,
  toJsonl,
} from '../../../modules/business-profile/index.js';
import { buildDraftEvalCases } from '../../../modules/campaigns/index.js';
import { buildResearchEvalCases } from '../../../modules/enrichment/index.js';
import { buildIcpEvalCases } from '../../../modules/icp/index.js';
import { EVAL_DIR } from './run-eval.js';

const write = (task: string, cases: Array<{ id: string }>) => {
  const dir = path.join(EVAL_DIR, task);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'cases.jsonl'), toJsonl(cases));
  process.stdout.write(`${task}: ${cases.length} cases written to ${dir}\n`);
};

const specs = loadSiteSpecs();
write('website.extract', await buildWebsiteEvalCases(specs));
write('icp.generate', buildIcpEvalCases(specs));
write('research.extract', await buildResearchEvalCases(specs));
write('draft.generate', buildDraftEvalCases(specs));
