// BYOK provider keys (PRD DISC-01, P2.1, ADR-0044) on the Channels page against the fake Hunter:
// add (tested on save), test, replace (with password confirmation when needed) and revoke. The
// key is never shown again, only its last 4 characters. Runs at 360 px, then checks desktop.
// Then discovery with that key (PRD DISC-02/03, P2.3, ADR-0047): plan, estimate, run, progress,
// View leads. Then discovery with no key of the workspace's own, on our key paid in credits
// (ADR-0055). Then a second key, Apollo, made the default (ADR-0056). The tests share the seed
// workspace's data keys, so they run serially here.
import type { Page } from '@playwright/test';
import {
  expect,
  expectAccessible,
  expectNoHorizontalOverflow,
  OWNER_STATE,
  SEED,
  test,
} from './fixtures';

test.use({ storageState: OWNER_STATE });
test.describe.configure({ mode: 'serial' });
test.setTimeout(120_000);

const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

async function rowMenu(page: Page, item: RegExp, provider = 'Hunter') {
  await page.getByRole('button', { name: `Actions for ${provider}` }).click();
  await page.getByRole('menuitem', { name: item }).click();
}

/** Leaves the seed workspace without a key for the provider, so the flow can run again. */
async function revokeIfConnected(page: Page, provider = 'Hunter') {
  const actions = page.getByRole('button', { name: `Actions for ${provider}` });
  if ((await actions.count()) === 0) return;
  await rowMenu(page, /Revoke/, provider);
  await page.getByRole('button', { name: 'Revoke key' }).click();
  await expect(actions).toHaveCount(0);
}

/** Connects a fake key for the provider (the Add dialog preselects the first one not connected). */
async function connect(page: Page, provider: 'Hunter' | 'Apollo') {
  const key = `fake_ok_${uid()}`;
  await page.getByRole('button', { name: 'Add provider' }).first().click();
  const add = page.getByRole('dialog', { name: 'Add a data provider' });
  if (provider === 'Apollo' && (await add.getByLabel('Apollo API key').count()) === 0) {
    await add.getByRole('combobox').click();
    await page.getByRole('option', { name: 'Apollo' }).click();
  }
  await add.getByLabel(`${provider} API key`).fill(key);
  await add.getByRole('button', { name: 'Test and connect' }).click();
  await expect(page.getByText(`key •••• ${key.slice(-4)}`)).toBeVisible();
}

test('an Owner adds, tests, replaces and revokes a Hunter key', async ({
  page,
  allowedConsole,
}, testInfo) => {
  // One project is enough: the seed workspace is shared, and this test sets 360 px itself.
  test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once, at 360 px and desktop');
  // A stale session makes "Replace key" answer 403 REAUTH_REQUIRED (by design).
  allowedConsole.push(/status of 403/);
  // The rejected replacement key is a 422 with a field error (by design).
  allowedConsole.push(/status of 422/);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(`/${SEED.workspace}/integrations`);
  await expect(page.getByRole('heading', { level: 1, name: 'Channels' })).toBeVisible();
  await revokeIfConnected(page);

  // Add: the key is tested by the API, then shown only as its last 4 characters.
  const key = `fake_ok_${uid()}`;
  await page.getByRole('button', { name: 'Add provider' }).first().click();
  const add = page.getByRole('dialog', { name: 'Add a data provider' });
  await expect(add.getByLabel('Hunter API key')).toHaveAttribute('type', 'password');
  await expectAccessible(page);
  await add.getByLabel('Hunter API key').fill(key);
  await add.getByRole('button', { name: 'Test and connect' }).click();
  await expect(page.getByText(`key •••• ${key.slice(-4)}`)).toBeVisible();
  await expect(page.getByText(key)).toHaveCount(0);
  await expectNoHorizontalOverflow(page);

  // Test the stored key.
  await rowMenu(page, /Test connection/);
  await expect(page.getByText('Connected to Hunter (Free plan).')).toBeVisible();

  // Replace: a rejected key keeps the old one; a good key replaces it.
  await rowMenu(page, /Replace key/);
  let replace = page.getByRole('dialog', { name: 'Replace Hunter key' });
  await replace.getByLabel('New API key').fill(`fake_invalid_${uid()}`);
  await replace.getByRole('button', { name: 'Test and replace' }).click();
  const reauth = page.getByRole('dialog', { name: 'Confirm your password' });
  if (await reauth.isVisible().catch(() => false)) {
    await reauth.getByLabel('Password').fill(SEED.password);
    await reauth.getByRole('button', { name: /Confirm/ }).click();
    replace = page.getByRole('dialog', { name: 'Replace Hunter key' });
  }
  await expect(replace.getByText('No user found for the API key supplied')).toBeVisible();
  const next = `fake_ok_${uid()}`;
  await replace.getByLabel('New API key').fill(next);
  await replace.getByRole('button', { name: 'Test and replace' }).click();
  await expect(page.getByText(`key •••• ${next.slice(-4)}`)).toBeVisible();

  // Desktop width: same page, no overflow, accessible.
  await page.setViewportSize({ width: 1280, height: 900 });
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);

  // Revoke: confirmation names the consequence; the row disappears.
  await rowMenu(page, /Revoke/);
  const confirm = page.getByRole('dialog', { name: 'Revoke Hunter key?' });
  await expect(confirm).toContainText('cannot be recovered');
  await confirm.getByRole('button', { name: 'Revoke key' }).click();
  await expect(page.getByRole('button', { name: 'Actions for Hunter' })).toHaveCount(0);
});

test('discovery: plan from the active ICP, estimate, run, follow progress and open the leads', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once; shares the seed Hunter key');
  await page.goto(`/${SEED.workspace}/integrations`);
  await expect(page.getByRole('heading', { level: 1, name: 'Channels' })).toBeVisible();
  await revokeIfConnected(page);
  const key = `fake_ok_${uid()}`;
  await page.getByRole('button', { name: 'Add provider' }).first().click();
  const add = page.getByRole('dialog', { name: 'Add a data provider' });
  await add.getByLabel('Hunter API key').fill(key);
  await add.getByRole('button', { name: 'Test and connect' }).click();
  await expect(page.getByText(`key •••• ${key.slice(-4)}`)).toBeVisible();

  try {
    await page.goto(`/${SEED.workspace}/find-leads`);
    await page.getByRole('link', { name: 'Run discovery' }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: 'Run discovery' })).toBeVisible();
    await page.getByRole('button', { name: 'Build search plan' }).click();
    await expect(page.getByText('Companies matching', { exact: true })).toBeVisible();
    await expect(page.getByText('2. Search plan', { exact: true })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await expectAccessible(page);

    await page.getByRole('button', { name: 'Run discovery' }).click();
    await page.waitForURL(/\/find-leads\/runs\//);
    await expect(page.getByRole('heading', { level: 1, name: 'Discovery run' })).toBeVisible();
    // The worker finishes the fake run in seconds; the page polls until it does.
    await expect(page.getByText(/Discovery (finished|stopped)/)).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Discovery finished')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await expectAccessible(page);

    await page.getByRole('link', { name: 'View leads' }).click();
    await expect(page.getByText('Leads from one discovery run')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Discovery runs' })).toBeVisible();
  } finally {
    await page.goto(`/${SEED.workspace}/integrations`);
    await revokeIfConnected(page);
  }
});

test('discovery without a key of its own uses ours and shows the cost in credits (ADR-0055)', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once; shares the seed Hunter key');
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(`/${SEED.workspace}/integrations`);
  await expect(page.getByRole('heading', { level: 1, name: 'Channels' })).toBeVisible();
  await revokeIfConnected(page);
  await expect(page.getByText('Using our Hunter account')).toBeVisible();
  await expect(page.getByText(/1 credit per contact found/)).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await page.goto(`/${SEED.workspace}/find-leads/discover`);
  await expect(page.getByRole('heading', { level: 1, name: 'Run discovery' })).toBeVisible();
  await expect(page.getByText('Connect a data provider first')).toHaveCount(0);
  await page.getByRole('button', { name: 'Build search plan' }).click();
  await expect(page.getByText('Discovery credits (up to)', { exact: true })).toBeVisible();
  await expect(page.getByText(/You have [\d,.]+ credits/)).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('button', { name: 'Run discovery' }).click();
  await page.waitForURL(/\/find-leads\/runs\//);
  await expect(page.getByText(/Discovery (finished|stopped)/)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText('Discovery finished')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);
});

test('with Hunter and Apollo keys, the default one runs discovery (ADR-0056)', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once; shares the seed data keys');
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(`/${SEED.workspace}/integrations`);
  await expect(page.getByRole('heading', { level: 1, name: 'Channels' })).toBeVisible();
  await revokeIfConnected(page, 'Hunter');
  await revokeIfConnected(page, 'Apollo');
  await connect(page, 'Hunter');
  await connect(page, 'Apollo');

  try {
    // The first key connected is the default until another is marked.
    const list = page.getByRole('list', { name: 'Connected data providers' });
    await expect(list.getByText('Default', { exact: true })).toHaveCount(1);
    await expect(list.locator('li', { hasText: 'Hunter' }).getByText('Default')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await expectAccessible(page);

    await rowMenu(page, /Make default/, 'Apollo');
    await expect(page.getByText('Apollo is now the default data provider.')).toBeVisible();
    await expect(list.locator('li', { hasText: 'Apollo' }).getByText('Default')).toBeVisible();
    await expect(list.getByText('Default', { exact: true })).toHaveCount(1);

    // The estimate is in Apollo credits, from the customer's Apollo plan.
    await page.goto(`/${SEED.workspace}/find-leads/discover`);
    await expect(page.getByRole('heading', { level: 1, name: 'Run discovery' })).toBeVisible();
    await page.getByRole('button', { name: 'Build search plan' }).click();
    await expect(page.getByText('Apollo credits (up to)', { exact: true })).toBeVisible();
    await expect(page.getByText('Discovery credits (up to)', { exact: true })).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await expectNoHorizontalOverflow(page);
    await expectAccessible(page);
  } finally {
    await page.goto(`/${SEED.workspace}/integrations`);
    await revokeIfConnected(page, 'Apollo');
    await revokeIfConnected(page, 'Hunter');
  }
});
