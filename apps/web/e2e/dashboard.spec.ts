// Dashboard smoke flow (ADR-0035/0036, WS-06): the main signed-in screens render on every
// project with no console errors and no sideways scrolling.
import { expect, expectNoHorizontalOverflow, OWNER_STATE, SEED, test } from './fixtures';

test.use({ storageState: OWNER_STATE });

const SCREENS: Array<[name: string, path: string, heading: RegExp]> = [
  ['dashboard', '', /.+/],
  ['sent', '/sent', /^Sent$/],
  ['email sequences', '/sequences', /^Email sequences$/],
  ['settings', '/settings', /^Settings$/],
  ['project docs', '/icp', /^Project docs$/],
  ['add website', '/business-profiles/new', /^Add your website$/],
  ['businesses', '/business-profiles', /^Businesses$/],
  ['guided setup', '/onboarding', /^(Set up your agent|Your agent is set up)$/],
  ['channels', '/integrations', /^Channels$/],
  ['find leads', '/find-leads', /^Find Leads$/],
  ['run discovery', '/find-leads/discover', /^Run discovery$/],
  ['import csv', '/find-leads/import', /^Import CSV$/],
  ['companies', '/companies', /^Companies$/],
  ['contacts', '/contacts', /^Contacts$/],
  ['analytics', '/analytics', /^Analytics$/],
  ['deliverability', '/analytics/deliverability', /^Analytics$/],
  ['usage', '/analytics/usage', /^Analytics$/],
  ['lead lists', '/lead-lists', /^Lead Lists$/],
];

for (const [name, path, heading] of SCREENS) {
  test(`${name} renders`, async ({ page }) => {
    await page.goto(`/${SEED.workspace}${path}`);
    await expect(page.getByRole('heading', { level: 1, name: heading }).first()).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });
}

test('settings shows workspace and profile tabs', async ({ page }) => {
  await page.goto(`/${SEED.workspace}/settings`);
  await expect(page.getByText('Postal address').first()).toBeVisible();
  await page.getByRole('tab', { name: 'Profile' }).click();
  await expect(page.getByText('Your details')).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test('a business profile opens for review from Project docs (BIZ-03)', async ({ page }) => {
  await page.goto(`/${SEED.workspace}/icp`);
  await page
    .getByRole('link', { name: /Review profile|Open profile/ })
    .first()
    .click();
  await expect(page).toHaveURL(/business-profiles\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('form', { name: 'Business profile' })).toBeVisible();
  await expect(page.getByLabel('Summary')).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test('an ICP opens in the versioned editor from Project docs (ICP-02)', async ({ page }) => {
  await page.goto(`/${SEED.workspace}/icp`);
  await page.locator('a[href*="/icps/"]').first().click();
  await expect(page).toHaveURL(/\/icps\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('form', { name: 'ICP' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Version history' })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});
