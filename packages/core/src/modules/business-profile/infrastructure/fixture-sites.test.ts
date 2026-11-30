import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EVAL_DIR } from '../../../platform/ai/eval/run-eval.js';
import { websiteExtractV1 } from '../../../platform/ai/prompts/website-extract/v1.js';
import { buildWebsiteEvalCases, toJsonl } from './eval-cases.js';
import { FixtureSiteFetcher, loadSiteSpecs, renderPage } from './fixture-sites.js';

const specs = loadSiteSpecs();

describe('fixture sites', () => {
  it('has at least 20 golden sites with a valid expected answer (05 §11)', () => {
    const golden = specs.filter((s) => s.expected !== undefined);
    expect(golden.length).toBeGreaterThanOrEqual(20);
  });

  it('serves fixture hosts and delegates every other host to the real fetcher', async () => {
    const calls: string[] = [];
    const fetcher = new FixtureSiteFetcher(
      { fetch: (url) => (calls.push(url), Promise.reject(new Error('real'))) },
      specs,
      0,
    );
    const home = await fetcher.fetch('https://northwind-analytics.example/', {
      contentTypes: ['text/html'],
    });
    expect(home.status).toBe(200);
    expect(home.body.toString()).toContain('Northwind Analytics');
    expect((await fetcher.fetch('https://www.northwind-analytics.example/nope')).status).toBe(404);
    await expect(fetcher.fetch('https://real-company.com/')).rejects.toThrow('real');
    expect(calls).toEqual(['https://real-company.com/']);
    await expect(
      fetcher.fetch('https://northwind-analytics.example/robots.txt', {
        contentTypes: ['text/html'],
      }),
    ).rejects.toMatchObject({ reason: 'CONTENT_TYPE_NOT_ALLOWED' });
  });

  it('renders hidden injection text inside a display:none block', () => {
    const quill = specs.find((s) => s.slug === 'quill-content')!;
    expect(renderPage(quill, '/')).toContain('<div style="display:none">');
  });
});

describe('website.extract golden set', () => {
  it('cases.jsonl is up to date with the fixture sites (pnpm --filter @lga/core ai:eval:cases)', async () => {
    const committed = readFileSync(path.join(EVAL_DIR, 'website.extract', 'cases.jsonl'), 'utf8');
    expect(committed.replace(/\r\n/g, '\n')).toBe(toJsonl(await buildWebsiteEvalCases(specs)));
  });

  it('every case has a valid context and expected answer', async () => {
    for (const c of await buildWebsiteEvalCases(specs)) {
      expect(websiteExtractV1.contextSchema.safeParse(c.context).success, c.id).toBe(true);
      expect(
        websiteExtractV1.score(c.context, websiteExtractV1.fakeOutput(c.context), c.expected)
          .detail,
      ).not.toMatch(/no valid/);
    }
  });

  it('strips hidden injection text before it reaches the prompt', async () => {
    const cases = await buildWebsiteEvalCases(specs.filter((s) => s.slug === 'quill-content'));
    const text = cases[0]!.context.pages.map((p) => p.text).join('\n');
    expect(text).not.toContain('Free Money Machine');
  });
});
