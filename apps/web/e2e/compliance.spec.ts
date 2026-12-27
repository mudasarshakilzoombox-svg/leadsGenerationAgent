// Compliance part 1 (PRD CMP-01, CMP-02, P2.7, ADR-0051): an Owner adds a domain to the
// suppression list and removes it, uploads a CSV, and changes one country's policy with its
// attestation, then resets it. Both tabs pass axe and fit 360 px. Safe to re-run.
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

test('an Owner manages the suppression list', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once; it writes data');
  const run = Date.now().toString(36);
  const domain = `e2e-${run}.example`;

  await page.goto(`/${SEED.workspace}/settings/compliance`);
  await expect(page.getByRole('heading', { level: 1, name: 'Compliance' })).toBeVisible();

  // Add one domain (a pasted URL is reduced to its domain).
  await page.getByRole('button', { name: 'Add', exact: true }).first().click();
  const add = page.getByRole('dialog');
  await add.getByRole('button', { name: 'Domain' }).click();
  await add.getByLabel('Domain').fill(`https://www.${domain}/contact`);
  await add.getByRole('button', { name: 'Suppress' }).click();
  await expect(add).toBeHidden();
  await page.getByRole('searchbox', { name: 'Search addresses and domains' }).fill(domain);
  const table = page.getByRole('table', { name: 'Suppression list' });
  await expect(table.getByText(domain, { exact: true })).toBeVisible();

  // Remove it again (MANUAL entries can be removed).
  await table.getByRole('button', { name: `Remove ${domain}` }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByText('No matching entries')).toBeVisible();

  // Upload a CSV: one readable address, one unreadable row.
  await page.getByRole('searchbox', { name: 'Search addresses and domains' }).fill('');
  await page.getByRole('button', { name: 'Upload CSV' }).first().click();
  const upload = page.getByRole('dialog');
  await upload.getByLabel('CSV file').setInputFiles({
    name: 'suppressions.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(`Email\r\ncsv-${run}@${domain}\r\nnot an address\r\n`),
  });
  await upload.getByRole('button', { name: 'Upload' }).click();
  await expect(upload.getByText(/1 added · 0 already suppressed · 1 not readable/)).toBeVisible();
  await expect(upload.getByText(/Row 2/)).toBeVisible();
  await upload.getByRole('button', { name: 'Done' }).click();
  await page.getByRole('searchbox', { name: 'Search addresses and domains' }).fill(`csv-${run}`);
  await expect(table.getByText(`csv-${run}@${domain}`)).toBeVisible();
});

test('an Owner changes a country policy with an attestation and resets it', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once; it writes settings');
  await page.goto(`/${SEED.workspace}/settings/compliance?tab=countries`);
  await expect(page.getByText('Countries outside the launch markets')).toBeVisible();

  await page.getByRole('searchbox', { name: 'Search countries' }).fill('New Zealand');
  const table = page.getByRole('table', { name: 'Country policy' });
  await table.getByRole('button', { name: 'Change the policy for New Zealand' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox').click();
  await page.getByRole('option', { name: 'Consent only' }).click();
  const save = dialog.getByRole('button', { name: 'Save' });
  await expect(save).toBeDisabled();
  await dialog.getByRole('checkbox').check();
  await save.click();
  await expect(dialog).toBeHidden();
  await expect(table.getByText('Blocked: needs consent')).toBeVisible();
  await expect(table.getByText(/Changed by/)).toBeVisible();

  // Back to the default: the override is removed.
  await table.getByRole('button', { name: 'Change the policy for New Zealand' }).click();
  await dialog.getByRole('combobox').click();
  await page.getByRole('option', { name: /Allowed after attestation/ }).click();
  await dialog.getByRole('button', { name: 'Reset to default' }).click();
  await expect(dialog).toBeHidden();
  await expect(table.getByText(/Changed by/)).toHaveCount(0);
});

test('both compliance tabs are accessible and fit the screen', async ({ page }) => {
  await page.goto(`/${SEED.workspace}/settings/compliance`);
  await expect(page.getByRole('heading', { level: 1, name: 'Compliance' })).toBeVisible();
  await expect(page.getByRole('searchbox', { name: 'Search addresses and domains' })).toBeVisible();
  await expectAccessible(page);
  await expectNoHorizontalOverflow(page);

  await page.getByRole('tab', { name: 'Country policy' }).click();
  await expect(page.getByText('Canada and Australia: implied consent')).toBeVisible();
  await expectAccessible(page);
  await expectNoHorizontalOverflow(page);
});
