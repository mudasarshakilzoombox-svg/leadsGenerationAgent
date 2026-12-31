#!/usr/bin/env node
// How much JavaScript each page loads, gzipped, against the budgets of ADR-0072. Reads the build
// output of apps/web (run `pnpm --filter @lga/web build` first); no dependency, about a second.
//   node infra/scripts/bundle-budget.mjs            table, exit 1 above a budget
//   node infra/scripts/bundle-budget.mjs --json     the same numbers as JSON
//   node infra/scripts/bundle-budget.mjs --why <route>   the chunks of one page, largest first
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

/** Kilobytes (1024 bytes), gzip. */
const BUDGET = { public: 260, app: 300 };

const root = path.resolve(import.meta.dirname, '../../apps/web/.next');
const sizes = new Map();
const size = (file) => {
  if (!sizes.has(file)) sizes.set(file, gzipSync(readFileSync(path.join(root, file))).length);
  return sizes.get(file);
};

const shared = JSON.parse(
  readFileSync(path.join(root, 'build-manifest.json'), 'utf8'),
).rootMainFiles;
const appDir = path.join(root, 'server/app');
const pages = readdirSync(appDir, { recursive: true, encoding: 'utf8' })
  .map((f) => f.replaceAll('\\', '/'))
  .filter((f) => f.endsWith('page_client-reference-manifest.js'));

const rows = pages.map((file) => {
  const text = readFileSync(path.join(appDir, file), 'utf8');
  const manifest = JSON.parse(
    text.slice(text.indexOf('{', text.indexOf('"] =')), text.lastIndexOf('}') + 1),
  );
  const chunks = new Set(shared);
  for (const [entry, files] of Object.entries(manifest.entryJSFiles)) {
    // Loaded only when they are shown.
    if (/\/(global-error|not-found)$/.test(entry) && !file.startsWith('_not-found')) continue;
    for (const f of files) chunks.add(f);
  }
  const route = `/${file.replace(/\/?page_client-reference-manifest\.js$/, '')}`;
  const bytes = [...chunks].reduce((n, f) => n + size(f), 0);
  // Marketing and sign-in pages are the first thing a visitor's phone loads.
  const kind = /^\/(\(marketing\)|\(auth\)|_not-found)/.test(route) ? 'public' : 'app';
  return { route: route.replace(/\/\([a-z]+\)/g, '') || '/', kind, kb: bytes / 1024, chunks };
});
rows.sort((a, b) => b.kb - a.kb);

const why = process.argv.indexOf('--why');
if (why > 0) {
  const row = rows.find((r) => r.route === process.argv[why + 1]);
  if (!row) throw new Error(`No page ${process.argv[why + 1]}`);
  for (const f of [...row.chunks].sort((a, b) => size(b) - size(a)))
    console.log(`${(size(f) / 1024).toFixed(1).padStart(7)}  ${f}`);
} else if (process.argv.includes('--json')) {
  console.log(
    JSON.stringify(Object.fromEntries(rows.map((r) => [r.route, Math.round(r.kb)])), null, 2),
  );
} else {
  const over = rows.filter((r) => r.kb > BUDGET[r.kind]);
  for (const r of rows)
    console.log(
      `${r.kb > BUDGET[r.kind] ? 'OVER' : ' ok '} ${r.kb.toFixed(0).padStart(4)} KB of ${BUDGET[r.kind]}  ${r.route}`,
    );
  if (over.length) {
    console.error(`\n${over.length} page(s) above the JavaScript budget (ADR-0072).`);
    process.exit(1);
  }
}
