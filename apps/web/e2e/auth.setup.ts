// Signs the seeded accounts in once per run and saves their sessions for the signed-in specs, so
// the suite stays far below the API's per-IP sign-in rate limit (10 per minute).
import { test as setup } from '@playwright/test';
import { ADMIN_STATE, openConsole } from './admin-console';
import { OWNER_STATE, signIn } from './fixtures';
import { makeUxRecords } from './ux-records';

setup('sign in as the seeded Owner', async ({ page }) => {
  await signIn(page);
  await page.context().storageState({ path: OWNER_STATE });
  await makeUxRecords(page);
});

setup('open the console as the seeded Super Admin', async ({ page }) => {
  setup.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await openConsole(page);
  await page.context().storageState({ path: ADMIN_STATE });
});
