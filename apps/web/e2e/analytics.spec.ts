// Reports and exports (PRD ANA-01 to ANA-04, ANA-08; ADR-0068) on every viewport.
import { readFile } from 'node:fs/promises';
import {
  expect,
  expectAccessible,
  expectNoHorizontalOverflow,
  OWNER_STATE,
  SEED,
  signIn,
  test,
} from './fixtures';

test.use({ storageState: OWNER_STATE });

test('from Analytics to a campaign report, keeping the range', async ({ page }, info) => {
  await page.goto(`/${SEED.workspace}/analytics`);
  await page
    .getByRole('group', { name: 'Date range' })
    .getByRole('link', { name: '90 days' })
    .click();
  await expect(page).toHaveURL(/\/analytics\?range=90d$/);
  await info.attach('overview', {
    body: await page.screenshot({ fullPage: true }),
    contentType: 'image/png',
  });

  const campaign = page.locator('main a[href*="/analytics/campaigns/"]:visible').first();
  const name = (await campaign.innerText()).split('\n')[0]!.trim();
  await campaign.click();
  await expect(page).toHaveURL(/\/analytics\/campaigns\/[0-9a-f-]{36}\?range=90d$/);
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Steps' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Mailboxes' })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);
  await info.attach('campaign', {
    body: await page.screenshot({ fullPage: true }),
    contentType: 'image/png',
  });

  await page.getByRole('link', { name: 'Open campaign' }).click();
  await expect(page).toHaveURL(/\/campaigns\/[0-9a-f-]{36}$/);
});

test('deliverability and usage keep the range between tabs', async ({ page }, info) => {
  await page.goto(`/${SEED.workspace}/analytics?range=7d`);
  const tabs = page.getByRole('navigation', { name: 'Reports' });
  for (const [tab, heading] of [
    ['Deliverability', 'Sending domains'],
    ['Usage', 'Plan limits'],
  ] as const) {
    await tabs.getByRole('link', { name: tab }).click();
    await expect(page).toHaveURL(new RegExp(`/analytics/${tab.toLowerCase()}\\?range=7d$`));
    await expect(page.getByText(heading, { exact: true })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await info.attach(tab, {
      body: await page.screenshot({ fullPage: true }),
      contentType: 'image/png',
    });
  }
});

test('an unknown campaign is not found', async ({ page }) => {
  await page.goto(`/${SEED.workspace}/analytics/campaigns/00000000-0000-7000-8000-000000000000`);
  await expect(page.getByText(/not found/i).first()).toBeVisible();
});

test.describe('with a fresh sign-in', () => {
  // Its own session: signing in on top of the saved one would end it for every later test.
  test.use({ storageState: { cookies: [], origins: [] } });

  test('leads download as CSV', async ({ page }, info) => {
    // 10 exports an hour per workspace: one viewport is enough.
    test.skip(info.project.name !== 'desktop-chrome');
    await signIn(page); // recent, so no extra password step
    await page.goto(`/${SEED.workspace}/analytics`);
    await page.getByRole('button', { name: 'Export CSV' }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: 'All leads' }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^leads-\d{4}-\d\d-\d\d\.csv$/);
    expect(await readFile(await download.path(), 'utf8')).toMatch(/^\uFEFF?Contact,Email,/);
    await expect(page.getByText(/^Exported [\d,]+ leads?\.$/)).toBeVisible();
  });
});
