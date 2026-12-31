// The Super Admin console end to end (PRD SA-01 to SA-06, CMP-06; ADR-0071): two-step setup, every
// page, credits, support view, write mode and its end, and the customer's audit log. The account
// is the seeded Super Admin; the authenticator is played with the key the page shows.
import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, expectAccessible, expectNoHorizontalOverflow, signIn, test } from './fixtures';

const SUPER = 'platform.admin@lga.test';
const shot = (page: Page, name: string) =>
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
let lastStep = 0;
async function code(page: Page): Promise<string> {
  const secret = readFileSync(KEY_FILE, 'utf8');
  // Each code works once; the next one is accepted up to 30 seconds early.
  let step = Math.max(Math.floor(Date.now() / 30_000), lastStep + 1);
  while (step > Math.floor(Date.now() / 30_000) + 1) await page.waitForTimeout(1_000);
  step = Math.max(step, Math.floor(Date.now() / 30_000));
  lastStep = step;
  return totp(secret, step);
}

async function openConsole(page: Page): Promise<void> {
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

test.describe.configure({ mode: 'serial' });

test('the console and a support visit', async ({ page, browser, allowedConsole }, info) => {
  test.skip(info.project.name !== 'desktop-chrome', 'One account, one authenticator: runs once.');
  test.setTimeout(600_000);
  allowedConsole.push(/40[34]/);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openConsole(page);

  // Every page renders, without sideways scrolling, and is accessible.
  const nav = page.getByRole('navigation', { name: 'Platform admin' });
  for (const name of [
    'Standing',
    'Kill switches',
    'Support access',
    'System health',
    'Platform audit log',
    'Two-step sign-in',
    'Workspaces',
  ]) {
    await nav.getByRole('link', { name }).click();
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
    await expect(page.getByRole('status', { name: 'Loading' })).toHaveCount(0);
    await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await expectAccessible(page);
    await shot(page, `admin-${name.toLowerCase().replace(/\W+/g, '-')}`);
  }

  // One workspace: add credits with a reason.
  await page.getByRole('searchbox').fill('Northwind');
  await page.getByRole('link', { name: 'Northwind Startup' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Northwind Startup' })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);
  await shot(page, 'admin-workspace');
  await page.getByRole('button', { name: 'Add or remove credits' }).click();
  await page.getByRole('spinbutton', { name: 'Credits' }).fill('25');
  await page.getByRole('textbox', { name: 'Reason' }).fill('Goodwill after the outage');
  await shot(page, 'admin-credits-dialog');
  await page.getByRole('button', { name: 'Add credits' }).click();
  await expect(page.getByText('Credits updated.')).toBeVisible();

  // Support view: read-only first.
  await page.getByRole('button', { name: 'Open for support' }).click();
  await page.getByRole('textbox', { name: 'Reason' }).fill('Ticket 42: the ICP looks wrong');
  await page.getByRole('button', { name: 'Open workspace' }).click();
  await page.waitForURL('**/northwind');
  const bar = page.getByRole('region', { name: 'Support view' });
  await expect(bar).toContainText(/Support view, read-only, ends in (30:00|29:\d\d)/);
  for (const [width, height] of [
    [1280, 800],
    [768, 1024],
    [360, 780],
  ] as const) {
    await page.setViewportSize({ width, height });
    for (const path of [
      '',
      '/contacts',
      '/inbox',
      '/billing',
      '/settings',
      '/settings/audit-log',
    ]) {
      await page.goto(`/northwind${path}`);
      await expect(bar).toBeVisible();
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expectNoHorizontalOverflow(page);
      if (path === '' || path === '/settings/audit-log') {
        await expect(page.getByRole('status', { name: 'Loading' })).toHaveCount(0);
        await expectAccessible(page);
        await shot(page, `support-${width}${path.replaceAll('/', '-')}`);
      }
    }
    // The visit is in the customer's log, as Support.
    await expect(
      page.getByText('Support opened the workspace for support').filter({ visible: true }).first(),
    ).toBeVisible();
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  // Another workspace is closed.
  expect((await page.goto('/acme-growth'))!.status()).toBe(404);
  await page.goto('/northwind/settings');
  await expect(page.getByRole('tab')).toHaveText(['Workspace', 'Team']);
  await expect(page.getByLabel('Legal company name')).toBeDisabled();

  // Write mode: the name is typed, one setting is fixed.
  await bar.getByRole('button', { name: 'Write mode' }).click();
  await page.getByRole('dialog').getByRole('textbox').fill('Northwind Startup');
  await expectAccessible(page);
  await shot(page, 'support-write-dialog');
  await page.getByRole('button', { name: 'Allow changes' }).click();
  await expect(bar).toContainText('Support view, changes on');
  const legal = page.getByLabel('Legal company name');
  await expect(legal).toBeEnabled();
  await legal.fill(`Northwind ${Date.now()} Inc.`);
  await page.getByRole('button', { name: /^Save/ }).first().click();
  await expect(page.getByText(/saved/i).first()).toBeVisible();
  await shot(page, 'support-write-mode');

  await bar.getByRole('button', { name: 'End' }).click();
  await page.waitForURL('**/admin/workspaces/*');
  await expect(bar).toHaveCount(0);
  expect((await page.goto('/northwind'))!.status()).toBe(404);

  // What the Owner sees afterwards: the visit, the change and the credits.
  const context = await browser.newContext({ viewport: { width: 360, height: 780 } });
  const owner = await context.newPage();
  await signIn(owner, 'noah.owner@northwind.test');
  await owner.goto('/northwind/settings/audit-log');
  for (const text of [
    'Support left the workspace',
    'Support changed the workspace settings',
    'Support adjusted the credits',
  ])
    await expect(owner.getByText(text).filter({ visible: true }).first()).toBeVisible();
  await expectAccessible(owner);
  await shot(owner, 'audit-log-owner-360');
  await owner.goto('/northwind/billing');
  await expect(
    owner.getByText('Goodwill after the outage').filter({ visible: true }).first(),
  ).toBeVisible();
  await context.close();
});

test('nobody else finds the console', async ({ page, allowedConsole }) => {
  allowedConsole.push(/404/);
  await signIn(page);
  expect((await page.goto('/admin/workspaces'))!.status()).toBe(404);
});
