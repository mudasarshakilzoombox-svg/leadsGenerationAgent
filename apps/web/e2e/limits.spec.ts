// Plan limits on screen (PRD §8.3, §9.1, P5.3, ADR-0070): a trial Owner sees every meter, reaches
// the business limit and is shown the way out, and is told before contacts are full. Runs at 1280,
// 768 and 360 px.
import type { Page } from '@playwright/test';
import { expect, expectAccessible, expectNoHorizontalOverflow, test } from './fixtures';

test.setTimeout(180_000);

const WIDTHS: Record<string, { width: number; height: number }> = {
  'desktop-chrome': { width: 1280, height: 800 },
  'iphone-14': { width: 768, height: 1024 },
  'pixel-7': { width: 360, height: 780 },
};
const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

async function newOwner(page: Page): Promise<string> {
  await page.goto('/login');
  await page.getByRole('link', { name: 'Continue with Google' }).click();
  await page.locator('input[name="email"]').fill(`e2e-limits-${uid()}@example.test`);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.waitForURL('**/workspaces');
  await page.getByLabel('Workspace name').fill(`Limits ${uid()}`);
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await page.waitForURL((url) => !/\/workspaces/.test(url.pathname));
  return new URL(page.url()).pathname.split('/')[1]!;
}

/** The real answer with other contact numbers: storing 950 contacts here would only be slow. */
async function contactsStored(page: Page, used: number): Promise<void> {
  await page.unroute('**/api/v1/workspaces/*/billing');
  await page.route('**/api/v1/workspaces/*/billing', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { usage: { contacts: { used: number } } };
    body.usage.contacts.used = used;
    await route.fulfill({ response, json: body });
  });
}

test('meters, the limit panel and the contacts warning', async ({ page, allowedConsole }, info) => {
  allowedConsole.push(/402/);
  await page.setViewportSize(WIDTHS[info.project.name]!);
  const slug = await newOwner(page);
  const check = async () => {
    await expectNoHorizontalOverflow(page);
    await expectAccessible(page);
  };

  await page.goto(`/${slug}/billing`);
  for (const name of [
    'Seats (incl. pending invites)',
    'Mailboxes',
    'Businesses',
    'Active campaigns',
    'Contacts stored',
    'Emails sent in the trial',
  ]) {
    await expect(page.getByRole('meter', { name })).toBeVisible();
  }
  await check();

  // The trial includes one business: the second is refused with the way out.
  const add = async (name: string) => {
    await page.goto(`/${slug}/business-profiles/new`);
    await page.getByLabel('Business name').fill(name);
    await page.getByLabel(/Website/).fill(`https://${name.toLowerCase()}.example`);
    await page.getByRole('button', { name: 'Enter details manually' }).click();
  };
  await add('Alphaco');
  await page.waitForURL(/business-profiles\/[0-9a-f-]{36}/);
  await add('Betaco');
  await expect(page.getByText('Business profile limit reached (1 of 1)')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Manage businesses' })).toBeVisible();
  await check();
  await page.getByRole('link', { name: 'See plans' }).click();
  await expect(page).toHaveURL(/\/billing#plans$/);

  await contactsStored(page, 950);
  await page.goto(`/${slug}/contacts`);
  await expect(page.getByText(/950 of 1,000 contacts stored/)).toBeVisible();
  await check();
  await contactsStored(page, 1000);
  await page.goto(`/${slug}/find-leads/import`);
  await expect(page.getByText('Stored contacts limit reached (1,000 of 1,000)')).toBeVisible();
  await check();
  await page.goto(`/${slug}/find-leads`);
  await expect(page.getByText('Stored contacts limit reached (1,000 of 1,000)')).toBeVisible();
  await check();
});
