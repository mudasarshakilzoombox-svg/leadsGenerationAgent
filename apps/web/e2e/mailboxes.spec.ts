// SMTP/IMAP mailboxes (PRD MBX-02, MBX-04, MBX-05, MBX-06; P3.1a, ADR-0053) on the Channels page
// against the fake mailbox provider and the fake DNS resolver: connect with a preset, see the DNS
// results and fix steps, raise the daily limit with the acknowledgement, pause and resume, then
// disconnect. Runs at 360 px, then checks desktop.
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
test.setTimeout(120_000);

const uid = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

async function mailboxMenu(page: Page, address: string, item: RegExp) {
  await page.getByRole('button', { name: `Actions for ${address}` }).click();
  await page.getByRole('menuitem', { name: item }).click();
}

test('an Owner connects a mailbox, checks its domain, sets limits, pauses and disconnects', async ({
  page,
}, testInfo) => {
  // One project is enough: the seed workspace is shared, and this test sets 360 px itself.
  test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once, at 360 px and desktop');
  const domain = `partial-${uid()}.test`;
  const address = `sam@${domain}`;
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto(`/${SEED.workspace}/integrations`);
  await expect(page.getByRole('heading', { level: 1, name: 'Channels' })).toBeVisible();

  // Connect: choose Gmail, the app-password guide is shown, the password is write-only.
  await page.getByRole('button', { name: 'Connect mailbox' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Connect a mailbox' });
  await dialog.getByRole('button', { name: /Gmail or Google Workspace/ }).click();
  await expect(dialog.getByText('You need an app password')).toBeVisible();
  await expect(dialog.getByLabel('App password')).toHaveAttribute('type', 'password');
  await expectAccessible(page);
  await expectNoHorizontalOverflow(page);
  await dialog.getByLabel('Email address').fill(address);
  await dialog.getByLabel('Email address').blur();
  const password = `fake_ok_${uid()}`;
  await dialog.getByLabel('App password').fill(password);
  await dialog.getByRole('button', { name: 'Test and connect' }).click();
  await expect(dialog).toBeHidden();
  const row = page
    .getByRole('list', { name: 'Connected mailboxes' })
    .getByRole('listitem')
    .filter({ hasText: address });
  await expect(row).toContainText('Connected');
  // Ramp-up: 5 a day to start (MBX-05 AC2).
  await expect(row).toContainText('/5 today (warming up to 30)');
  await expect(page.getByText(password)).toHaveCount(0);

  try {
    // DNS: re-check shows per-record results and fix steps per DNS host (MBX-04).
    const card = page
      .getByRole('list', { name: 'Sending domains' })
      .getByRole('listitem')
      .filter({ hasText: domain });
    await card.getByRole('button', { name: /Re-check/ }).click();
    await expect(card.getByText('DKIM missing')).toBeVisible();
    await expect(card.getByText(/Not ready/)).toBeVisible();
    await card.getByRole('button', { name: /How to fix/ }).click();
    await expect(card.getByText(/Fix DKIM/)).toBeVisible();
    await expect(card.getByLabel('Where is your DNS hosted?')).toBeVisible();
    await expect(card.getByRole('button', { name: 'Copy DKIM record name' })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await expectAccessible(page);

    // Settings: above 50 a day needs the acknowledgement (MBX-05 AC1).
    await mailboxMenu(page, address, /Sending settings/);
    const settings = page.getByRole('dialog', { name: 'Sending settings' });
    await settings.getByLabel('Daily limit').fill('60');
    await expect(settings.getByRole('button', { name: 'Save' })).toBeDisabled();
    await settings.getByLabel(/I understand the risk/).check();
    await settings.getByRole('button', { name: 'Save' }).click();
    await expect(settings).toBeHidden();
    await expect(row).toContainText('warming up to 60');

    // Pause and resume (MBX-06).
    await mailboxMenu(page, address, /^Pause$/);
    await expect(row).toContainText('Paused');
    await mailboxMenu(page, address, /^Resume$/);
    await expect(row).toContainText('Connected');

    // Desktop width: same page, no overflow, accessible.
    await page.setViewportSize({ width: 1280, height: 900 });
    await expectNoHorizontalOverflow(page);
    await expectAccessible(page);
  } finally {
    // Disconnect: the confirmation names the consequence; the row disappears.
    await mailboxMenu(page, address, /Disconnect/);
    const confirm = page.getByRole('dialog', { name: `Disconnect ${address}?` });
    await expect(confirm).toContainText('password is deleted');
    await confirm.getByRole('button', { name: 'Disconnect' }).click();
    await expect(page.getByRole('button', { name: `Actions for ${address}` })).toHaveCount(0);
  }
});
