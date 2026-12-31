// Records the quality pass needs and the seed does not have (P6.2).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { HEADERS, json } from './launched-campaign';
import { SEED, SEED_ID } from './seed';

export const UX_IDS_FILE = 'e2e/.auth/ux-ids.json';

/** One planned search, one uploaded file and one data request, made once per database. */
export async function makeUxRecords(page: Page): Promise<void> {
  const { data } = await json<{ data: Array<{ workspace: { id: string; slug: string } }> }>(
    await page.request.get('/api/v1/workspaces', { headers: HEADERS }),
    200,
  );
  const workspace = data.find((m) => m.workspace.slug === SEED.workspace)!.workspace.id;
  const known = existsSync(UX_IDS_FILE)
    ? (JSON.parse(readFileSync(UX_IDS_FILE, 'utf8')) as Record<string, string>)
    : {};
  const base = `/api/v1/workspaces/${workspace}`;
  if (known.run) {
    const still = await page.request.get(`${base}/discovery-runs/${known.run}`);
    if (still.ok()) return;
  }
  const key = Date.now().toString(36);
  const run = await json<{ id: string }>(
    await page.request.post(`${base}/discovery-runs`, {
      data: { icpId: SEED_ID.icp },
      headers: { ...HEADERS, 'idempotency-key': `ux-run-${key}` },
    }),
    201,
  );
  const request = await json<{ id: string }>(
    await page.request.post(`${base}/dsar-requests`, {
      data: { type: 'ACCESS', email: `ux-${key}@dsar.example` },
      headers: { ...HEADERS, 'idempotency-key': `ux-dsar-${key}` },
    }),
    201,
  );
  const file = await page.request.post(`${base}/imports`, {
    multipart: {
      file: {
        name: 'leads.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from('First name,Email,Company\nAda,ada@ux.example,UX Ltd\n'),
      },
    },
    headers: { ...HEADERS, 'idempotency-key': `ux-import-${key}` },
  });
  const upload = await json<{ import: { id: string } }>(file, 201);
  const ids = { workspace, run: run.id, request: request.id, import: upload.import.id };
  writeFileSync(UX_IDS_FILE, JSON.stringify(ids));
}
