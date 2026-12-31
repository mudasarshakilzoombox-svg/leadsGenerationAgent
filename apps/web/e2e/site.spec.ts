// Public site (ADR-0061): landing, pricing, contact and the app entry, on all three viewports.
import { PLANS } from '@lga/contracts';
import { expect, expectNoHorizontalOverflow, OWNER_STATE, SEED, test } from './fixtures';

const usd = (cents: number) => `$${cents / 100}`;

test('the landing page names the product and leads to the trial', async ({ page }, info) => {
  await page.goto('/');
  await expect(
    page.getByRole('heading', { level: 1, name: /lead generation and cold email/i }),
  ).toBeVisible();
  await expect(page.getByText(`${PLANS.trial.trialDays}-day trial`).first()).toBeVisible();
  await expectNoHorizontalOverflow(page);

  if (info.project.name === 'desktop-chrome') {
    await page.getByRole('button', { name: 'Pause the demo' }).click();
    await expect(page.getByRole('button', { name: 'Play the demo' })).toBeVisible();
  } else {
    const menu = page.getByRole('button', { name: 'Open menu' });
    await menu.click();
    await expect(page.getByRole('button', { name: 'Close menu' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await page
      .getByRole('navigation', { name: 'Menu' })
      .getByRole('link', { name: 'Pricing' })
      .click();
    await page.waitForURL('**/pricing');
  }
});

test('the review demo approves and rejects drafts', async ({ page }) => {
  await page.goto('/');
  const demo = page.getByRole('group', { name: 'Try the review queue' });
  await demo.scrollIntoViewIfNeeded();
  await demo.getByRole('button', { name: /Approve/ }).click();
  await demo.getByRole('button', { name: /Reject/ }).click();
  await demo.getByRole('button', { name: /Approve/ }).click();
  await expect(demo.getByText('Queue clear')).toBeVisible();
  await expect(demo.getByText(/2 approved and scheduled, 1 rejected/)).toBeVisible();
});

test('pricing shows catalog prices and switches to annual', async ({ page }) => {
  await page.goto('/pricing');
  await expect(page.getByText(usd(PLANS.growth.prices.monthly), { exact: true })).toBeVisible();
  await page.getByText('Annual', { exact: true }).click();
  await expect(
    page.getByText(usd(PLANS.growth.prices.annualPerMonth), { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(usd(PLANS.growth.prices.monthly), { exact: true })).toHaveCount(0);
  await expectNoHorizontalOverflow(page);
});

test('the contact form checks its fields before opening an email', async ({ page }) => {
  await page.goto('/contact');
  const write = page.getByRole('button', { name: 'Write the email' });
  // CI sets SUPPORT_EMAIL; without it there is no form (ADR-0072).
  test.skip((await write.count()) === 0, 'SUPPORT_EMAIL is not set');
  await write.click();
  await expect(page.getByText('Enter your name.')).toBeVisible();
  await expect(page.getByText('Enter a valid email address.')).toBeVisible();
  await expect(page.getByText('Write at least 10 characters.')).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test('/app sends visitors to sign in', async ({ page }) => {
  await page.goto('/app');
  await page.waitForURL('**/login');
});

test.describe('signed in', () => {
  test.use({ storageState: OWNER_STATE });

  test('the landing page offers the app and /app opens the workspace', async ({ page }, info) => {
    await page.goto('/');
    if (info.project.name !== 'desktop-chrome')
      await page.getByRole('button', { name: 'Open menu' }).click();
    await page
      .getByRole('link', { name: /Open app/ })
      .first()
      .click();
    await page.waitForURL(`**/${SEED.workspace}`);
  });
});
