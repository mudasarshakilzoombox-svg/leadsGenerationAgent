// Paying for a plan (PRD BIL-01 to BIL-06, P5.2, ADR-0069) against the fake Stripe: a new Owner
// goes from trial to a paid plan, buys credits, changes the plan, misses a payment, pays and
// cancels. Runs at 1280, 768 and 360 px.
import type { Page } from '@playwright/test';
import {
  expect,
  expectAccessible,
  expectNoHorizontalOverflow,
  SEED,
  signIn,
  test,
} from './fixtures';

test.setTimeout(240_000);

const WIDTHS: Record<string, { width: number; height: number }> = {
  'desktop-chrome': { width: 1280, height: 800 },
  'iphone-14': { width: 768, height: 1024 },
  'pixel-7': { width: 360, height: 780 },
};
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

async function newOwner(page: Page): Promise<string> {
  await page.goto('/login');
  await page.getByRole('link', { name: 'Continue with Google' }).click();
  await page.locator('input[name="email"]').fill(`e2e-billing-${uid()}@example.test`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.waitForURL('**/workspaces');
  await page.getByLabel('Workspace name').fill(`Paying ${uid()}`);
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await page.waitForURL((url) => !/\/workspaces/.test(url.pathname));
  return new URL(page.url()).pathname.split('/')[1]!;
}

/** Webhooks are processed in the background: reload until the page shows it. */
async function eventually(page: Page, text: string | RegExp): Promise<void> {
  await expect(async () => {
    await page.reload();
    await expect(page.getByText(text).first()).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 45_000 });
}

test('an Owner pays, buys credits, changes, recovers and cancels', async ({ page }, info) => {
  await page.setViewportSize(WIDTHS[info.project.name]!);
  const slug = await newOwner(page);
  const billing = `/${slug}/billing`;
  const check = async () => {
    await expectNoHorizontalOverflow(page);
    await expectAccessible(page);
  };

  // Trial: the plan is chosen here, credit packs wait for a paid plan.
  await page.goto(billing);
  await expect(page.getByText(/^Trial ends/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Buy credits' })).toBeDisabled();
  await check();
  await page.getByRole('button', { name: 'Choose Starter' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Extra mailboxes').fill('1');
  await expect(dialog.getByText('$54 / month')).toBeVisible();
  await check();
  await dialog.getByRole('button', { name: 'Continue to payment' }).click();

  // The hosted page, then back: the return page waits for the server.
  await page.getByRole('link', { name: 'Pay now', exact: true }).click();
  await page.waitForURL(/\/billing\/return\?checkout=/);
  await expect(page.getByRole('heading', { name: 'Welcome to Starter' })).toBeVisible();
  await expect(page.getByText(/2,000 credits were added/)).toBeVisible();
  await check();

  // Credit pack.
  await page.getByRole('link', { name: 'See billing' }).click();
  await page.getByRole('button', { name: 'Buy credits' }).click();
  await expect(dialog).toBeVisible();
  await check();
  await dialog.getByRole('button', { name: /^Buy 1,000 credits/ }).click();
  await page.getByRole('link', { name: 'Pay now', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your credits are here' })).toBeVisible();

  // Upgrade: today's price first, then it applies at once.
  await page.goto(billing);
  await page.getByRole('button', { name: 'Change to Growth' }).click();
  await expect(dialog.getByText(/You pay .* today, tax included/)).toBeVisible();
  await check();
  await dialog.getByRole('button', { name: 'Pay and change' }).click();
  await expect(dialog).toBeHidden();
  await eventually(page, /^Billed monthly · 1 extra mailbox · renews/);
  await expect(page.getByRole('button', { name: 'Change to Starter' })).toBeVisible();

  // Downgrade: at the period end, and undone.
  await page.getByRole('button', { name: 'Change to Starter' }).click();
  await dialog.getByRole('button', { name: 'Schedule the change' }).click();
  await expect(page.getByText(/Your plan changes to Starter/)).toBeVisible();
  await check();
  await page.getByRole('button', { name: 'Keep my plan' }).click();
  await expect(page.getByText(/Your plan changes to Starter/)).toBeHidden();

  // A declined renewal, then a working card.
  const portal = page.getByRole('button', { name: 'Card, invoices and cancelling' });
  await portal.click();
  await page.getByRole('link', { name: 'Use a card that is declined' }).click();
  await page.getByRole('link', { name: 'Let the paid period end now' }).click();
  await page.getByRole('link', { name: 'Back to the workspace' }).click();
  await eventually(page, 'The last payment failed.');
  await check();
  await portal.click();
  await page.getByRole('link', { name: /Use a working card/ }).click();
  await page.getByRole('link', { name: 'Back to the workspace' }).click();
  await expect(async () => {
    await page.reload();
    await expect(portal).toBeVisible();
    await expect(page.getByText('The last payment failed.')).toBeHidden({ timeout: 2_000 });
  }).toPass({ timeout: 45_000 });

  // Cancel, and the end of the paid period.
  await portal.click();
  await page.getByRole('link', { name: 'Cancel the plan at period end' }).click();
  await page.getByRole('link', { name: 'Back to the workspace' }).click();
  await eventually(page, /Your plan ends on/);
  await portal.click();
  await page.getByRole('link', { name: 'Let the paid period end now' }).click();
  await page.getByRole('link', { name: 'Back to the workspace' }).click();
  await eventually(page, 'Your plan has ended.');
  await expect(page.getByRole('button', { name: 'Choose Growth' })).toBeEnabled();
  await check();
});

test('a plan arranged with us says so, and an unknown payment is not found', async ({
  page,
  allowedConsole,
}) => {
  allowedConsole.push(/404/);
  await signIn(page);
  await page.goto(`/${SEED.workspace}/billing`);
  await expect(page.getByText(/arranged with us directly/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Change to Growth' })).toBeDisabled();
  await page.goto(
    `/${SEED.workspace}/billing/return?checkout=00000000-0000-7000-8000-000000000001`,
  );
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  await expect(page.getByText(/Payment confirmed/)).toHaveCount(0);
});
