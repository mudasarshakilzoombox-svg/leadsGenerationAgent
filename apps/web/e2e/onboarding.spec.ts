// Guided first run (PRD WS-08, P1.4, ADR-0043): a brand-new user creates a workspace and reaches
// an active ICP in one session, without leaving the setup. The "first ICP activated" milestone
// shows once. Runs on desktop and at 360 px (the Pixel 7 project, narrowed).
import type { Page } from '@playwright/test';
import { expect, expectAccessible, expectNoHorizontalOverflow, test } from './fixtures';

// Fake mode crawls the fixture site and runs the fake AI: quick, but the worker polls.
test.setTimeout(180_000);

const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

async function signUpWithFakeGoogle(page: Page): Promise<void> {
  await page.goto('/login');
  await page.getByRole('link', { name: 'Continue with Google' }).click();
  await page.locator('input[name="email"]').fill(`e2e-setup-${uid()}@example.test`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.waitForURL('**/workspaces');
}

test('a new user reaches an active ICP through the guided setup', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name === 'iphone-14', 'covered by desktop and the 360 px run');
  if (testInfo.project.name === 'pixel-7') await page.setViewportSize({ width: 360, height: 780 });

  await signUpWithFakeGoogle(page);

  // New workspace with a website: lands straight in the setup, website prefilled.
  await page.getByLabel('Workspace name').fill(`Northwind ${uid()}`);
  await page.getByLabel('Company website (optional)').fill('https://northwind-analytics.example');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await page.waitForURL(/\/onboarding$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Set up your agent' })).toBeVisible();
  await expect(page.getByLabel('Website', { exact: true })).toHaveValue(
    'https://northwind-analytics.example',
  );
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);

  // 1 → 2: analyse, then review.
  await page.getByRole('button', { name: 'Analyze website' }).click();
  await page.waitForURL(/\/onboarding\?profile=/);
  await expect(page.getByRole('heading', { name: 'Review your business' })).toBeVisible();
  const looksRight = page.getByRole('button', { name: 'Looks right' });
  await expect(looksRight).toBeEnabled({ timeout: 120_000 });
  await expectNoHorizontalOverflow(page);
  await looksRight.click();

  // 3: the proposals arrive (generated automatically after "Looks right").
  await expect(
    page.getByRole('heading', { name: 'Review your ideal customer profiles' }),
  ).toBeVisible();
  const firstIcp = page.getByRole('radio').first();
  await expect(firstIcp).toBeVisible({ timeout: 120_000 });
  await expectNoHorizontalOverflow(page);
  await firstIcp.check();
  await page.getByRole('button', { name: 'Continue' }).click();

  // 4: activate, then the milestone.
  await expect(page.getByRole('heading', { name: 'Activate your ICP' })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  const seen = page.waitForResponse((r) =>
    r.url().endsWith('/milestones/FIRST_ICP_ACTIVATED/seen'),
  );
  await page.getByRole('button', { name: 'Activate this ICP' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Your agent is set up' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Your first ICP is live' })).toBeVisible();
  expect((await seen).status()).toBe(204);
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);

  // Shown once: after a reload the setup stays done and the milestone is gone.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Your agent is set up' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Your first ICP is live' })).toHaveCount(0);
});
