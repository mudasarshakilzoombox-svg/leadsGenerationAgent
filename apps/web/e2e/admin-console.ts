// The Super Admin's console session (ADR-0071). The seeded account keeps its authenticator between
// runs on the same database, so its key and the last code used are remembered in e2e/.auth.
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, expectAccessible, signIn } from './fixtures';

/** Saved console session, written by auth.setup.ts (git-ignored). */
export const ADMIN_STATE = 'e2e/.auth/admin.json';

const SUPER = 'platform.admin@lga.test';
export const shot = (page: Page, name: string) =>
  process.env.E2E_SHOTS
    ? page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, fullPage: true })
    : Promise.resolve();

function totp(secret: string, step: number): string {
  let bits = '';
  for (const c of secret.replace(/\s/g, ''))
    bits += 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', key).update(counter).digest();
  const at = mac[19]! & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

// The seeded account keeps its app between runs on the same database: remember its key.
const KEY_FILE = 'e2e/.auth/super-admin-key.txt';
const STEP_FILE = 'e2e/.auth/super-admin-step.txt';
async function code(page: Page): Promise<string> {
  const secret = readFileSync(KEY_FILE, 'utf8');
  // Each code works once; the next one is accepted up to 30 seconds early.
  const lastStep = existsSync(STEP_FILE) ? Number(readFileSync(STEP_FILE, 'utf8')) : 0;
  let step = Math.max(Math.floor(Date.now() / 30_000), lastStep + 1);
  while (step > Math.floor(Date.now() / 30_000) + 1) await page.waitForTimeout(1_000);
  step = Math.max(step, Math.floor(Date.now() / 30_000));
  writeFileSync(STEP_FILE, String(step));
  return totp(secret, step);
}

export async function openConsole(page: Page): Promise<void> {
  await signIn(page, SUPER);
  await page.goto('/admin');
  const setup = page.getByRole('button', { name: 'Start setup' });
  await expect(setup.or(page.getByRole('textbox', { name: 'Code', exact: true }))).toBeVisible();
  if (await setup.isVisible()) {
    await expectAccessible(page);
    await setup.click();
    await expect(page.getByRole('img', { name: /QR code/ })).toBeVisible();
    const key = (await page.getByTestId('mfa-key').textContent())!;
    writeFileSync(KEY_FILE, key.replace(/\s/g, ''));
    await shot(page, 'admin-setup');
    await page.getByRole('textbox', { name: 'Code', exact: true }).fill(await code(page));
    await page.getByRole('button', { name: 'Turn on' }).click();
    await expect(
      page.getByRole('list', { name: 'Recovery codes' }).getByRole('listitem'),
    ).toHaveCount(10);
    await expectAccessible(page);
    await shot(page, 'admin-recovery-codes');
    await page.getByLabel('I saved these codes').check();
    await page.getByRole('button', { name: 'Done' }).click();
  } else {
    if (!existsSync(KEY_FILE)) throw new Error('Unknown authenticator key: use a fresh database.');
    await page.getByRole('textbox', { name: 'Code', exact: true }).fill(await code(page));
    await page.getByRole('button', { name: 'Continue' }).click();
  }
  await expect(page.getByRole('heading', { level: 1, name: 'Workspaces' })).toBeVisible();
}
