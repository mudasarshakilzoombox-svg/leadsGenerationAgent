// CSV import (PRD DISC-04, P2.4, ADR-0048): upload a CSV, keep the auto-detected mapping, attest
// the lawful basis and source, follow the import to its summary, download the error report and
// open the imported contacts. Runs once on desktop: it adds contacts to the seed workspace.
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

test('an Owner imports a CSV with an attestation and gets a summary and an error report', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once; it adds contacts');
  const run = `${Date.now().toString(36)}`;
  const csv = [
    'Email,First Name,Last Name,Job Title,Company,Website',
    `ann.${run}@e2e-acme.example,Ann,Lee-${run},CEO,E2E Acme,e2e-acme.example`,
    `bo.${run}@e2e-acme.example,Bo,Ng-${run},CTO,E2E Acme,e2e-acme.example`,
    'not-an-email,Cy,Day,COO,E2E Acme,e2e-acme.example',
  ].join('\r\n');

  await page.goto(`/${SEED.workspace}/find-leads`);
  await page.getByRole('link', { name: 'Import CSV' }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Import CSV' })).toBeVisible();
  await expectAccessible(page);

  await page.getByLabel('CSV file').setInputFiles({
    name: `e2e-${run}.csv`,
    mimeType: 'text/csv',
    buffer: Buffer.from(csv, 'utf8'),
  });
  await expect(page.getByText('2. Map the columns', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Preview of the first rows' })).toContainText(
    `ann.${run}`,
  );
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);

  const start = page.getByRole('button', { name: 'Start import' });
  await expect(start).toBeDisabled();
  await page.getByRole('radio', { name: /Our own customer data/ }).check();
  await page.getByLabel('Where does this data come from?').fill('E2E test export from our CRM');
  await expect(start).toBeEnabled();
  await start.click();

  await page.waitForURL(/\/find-leads\/imports\//);
  await expect(page.getByText('Import finished')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText('2 new contacts', { exact: false })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);

  const report = page.getByRole('link', { name: 'Download error report' });
  const href = await report.getAttribute('href');
  const res = await page.request.get(href!);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-disposition']).toContain('attachment');
  expect(await res.text()).toContain('4,The email address is not valid.');

  await page.getByRole('link', { name: 'View contacts' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});
