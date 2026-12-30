// Accessibility gate (01-frontend §13): axe on the main pages, failing on serious or critical
// violations against WCAG 2.1 A/AA.
import { expectAccessible, OWNER_STATE, SEED, test } from './fixtures';

for (const path of [
  '/login',
  '/signup',
  '/forgot-password',
  '/',
  '/pricing',
  '/about',
  '/contact',
  '/privacy',
  '/terms',
  '/security',
]) {
  test(`${path} has no serious accessibility issues`, async ({ page }) => {
    await page.goto(path);
    await page.getByRole('main').waitFor();
    await expectAccessible(page);
  });
}

test.describe('signed in', () => {
  test.use({ storageState: OWNER_STATE });
  for (const path of [
    '',
    '/settings',
    '/sequences',
    '/icp',
    '/business-profiles/new',
    '/business-profiles',
    '/onboarding',
    '/integrations',
    '/find-leads',
    '/find-leads/discover',
    '/find-leads/import',
    '/companies',
    '/contacts',
    '/lead-lists',
    '/analytics',
    '/analytics/deliverability',
    '/analytics/usage',
  ]) {
    test(`/${SEED.workspace}${path} has no serious accessibility issues`, async ({ page }) => {
      await page.goto(`/${SEED.workspace}${path}`);
      await page.getByRole('heading', { level: 1 }).first().waitFor();
      await expectAccessible(page);
    });
  }

  test('a business profile review page has no serious accessibility issues', async ({ page }) => {
    await page.goto(`/${SEED.workspace}/icp`);
    await page
      .getByRole('link', { name: /Review profile|Open profile/ })
      .first()
      .click();
    await page.getByLabel('Summary').waitFor();
    await expectAccessible(page);
  });

  test('the ICP editor has no serious accessibility issues', async ({ page }) => {
    await page.goto(`/${SEED.workspace}/icp`);
    await page.locator('a[href*="/icps/"]').first().click();
    await page.getByRole('form', { name: 'ICP' }).waitFor();
    await expectAccessible(page);
  });
});
