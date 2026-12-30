// Records (PRD DISC-05, DISC-06, CMP-03, P2.5, ADR-0049): add a contact by hand with a lawful
// basis, edit it (provenance becomes "entered by hand"), add it to a new list, exclude, delete and
// restore it, export as the Owner; on phones, select cards and open the filter sheet.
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

test('an Owner adds, edits, lists, excludes, deletes, restores and exports a contact', async ({
  page,
  allowedConsole,
}, testInfo) => {
  // Signed in over 15 minutes ago: the export answers 403 first and asks for the password.
  allowedConsole.push(/403/);
  test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once; it adds a contact');
  const run = Date.now().toString(36);
  const email = `rec.${run}@e2e-records.example`;

  // Manual add (DISC-06 AC1): the lawful basis is required.
  await page.goto(`/${SEED.workspace}/contacts`);
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();
  await page.getByRole('button', { name: 'Add contact' }).first().click();
  const add = page.getByRole('dialog', { name: 'Add a contact' });
  await add.getByLabel('First name').fill('Rec');
  await add.getByLabel('Last name').fill(`Ord ${run}`);
  await add.getByLabel('Business email').fill(email);
  await add.getByLabel('Job title').fill('Head of Support');
  await add.getByLabel('Company', { exact: true }).fill('E2E Records');
  await add.getByRole('button', { name: 'Add contact' }).click();
  await expect(add.getByText('Choose the lawful basis for storing this contact.')).toBeVisible();
  await expectAccessible(page);
  await add.getByRole('radio').first().check();
  await add.getByRole('button', { name: 'Add contact' }).click();
  await page.waitForURL(/\/contacts\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('heading', { level: 1, name: `Rec Ord ${run}` })).toBeVisible();
  await expect(page.getByText('Added by hand')).toBeVisible();

  // Edit: the changed field's source becomes "entered by hand" (CMP-03).
  await page.getByRole('button', { name: 'Edit' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit contact' });
  await edit.getByLabel('Job title').fill('VP Support');
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(edit).toBeHidden();
  await expect(page.getByText('VP Support').first()).toBeVisible();
  await expect(page.getByRole('list', { name: 'Field sources' })).toContainText('Entered by hand');
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);

  // Add to a new list for an active ICP (owner decision 2026-12-03).
  await page.getByRole('button', { name: 'Add to list' }).click();
  const toList = page.getByRole('dialog', { name: /Add 1 contact to a list/ });
  await toList.getByRole('combobox', { name: 'List' }).click();
  await page.getByRole('option', { name: 'New list…' }).click();
  await toList.getByLabel('New list name').fill(`E2E list ${run}`);
  const icp = toList.getByRole('combobox', { name: 'ICP' });
  if ((await icp.textContent())?.includes('Choose an ICP')) {
    await icp.click();
    await page.getByRole('option').first().click();
  }
  await toList.getByRole('button', { name: 'Add to list' }).click();
  await expect(page.getByText(new RegExp(`1 lead added to E2E list ${run}`))).toBeVisible();

  // Grid: search, select, exclude, include, delete, restore (DISC-05).
  await page.goto(`/${SEED.workspace}/contacts`);
  await page.getByRole('searchbox').fill(email);
  // The search is debounced and clears the selection when it applies: wait for its result first.
  await expect(page.getByRole('checkbox', { name: /^Select (?!all)/ })).toHaveCount(1);
  const row = page.getByRole('checkbox', { name: `Select Rec Ord ${run}` }).first();
  await row.check();
  const bar = page.getByRole('region', { name: 'Bulk actions' });
  await expect(bar).toContainText('1 selected');
  await expectAccessible(page);
  await bar.getByRole('button', { name: 'Exclude' }).click();
  await expect(page.getByText('1 contact excluded.')).toBeVisible();

  await page.getByRole('button', { name: 'Do not contact' }).click();
  await page
    .getByRole('checkbox', { name: `Select Rec Ord ${run}` })
    .first()
    .check();
  await bar.getByRole('button', { name: 'Include again' }).click();
  await expect(page.getByText('1 contact included again.')).toBeVisible();

  await page.getByRole('button', { name: 'All', exact: true }).click();
  await page
    .getByRole('checkbox', { name: `Select Rec Ord ${run}` })
    .first()
    .check();
  await bar.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete 1 contact' }).click();
  await expect(page.getByText(/1 contact deleted/)).toBeVisible();

  await page.getByRole('button', { name: 'Recently deleted' }).click();
  await page
    .getByRole('checkbox', { name: `Select Rec Ord ${run}` })
    .first()
    .check();
  await bar.getByRole('button', { name: 'Restore' }).click();
  await expect(page.getByText('1 contact restored.')).toBeVisible();
  // Toasts sit over the header actions; hovering pauses them, so let it close first.
  await expect(page.getByText('1 contact restored.')).toBeHidden({ timeout: 15_000 });

  // Export (Owner/Admin, recent sign-in, audited): the CSV downloads with the filtered row.
  await page.getByRole('button', { name: 'All', exact: true }).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  const reauth = page.getByRole('dialog', { name: 'Confirm your password' });
  if (await reauth.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await reauth.getByLabel('Password').fill(SEED.password);
    await reauth.getByRole('button', { name: 'Confirm' }).click();
  }
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^contacts-\d{4}-\d{2}-\d{2}\.csv$/);
  const csv = await (await file.createReadStream()).toArray();
  expect(Buffer.concat(csv).toString('utf8')).toContain(email);
});

test('contacts grid on a phone: select cards and open the filter sheet', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name === 'desktop-chrome', 'mobile layouts only');
  await page.goto(`/${SEED.workspace}/contacts`);
  await expect(page.getByRole('heading', { level: 1, name: 'Contacts' })).toBeVisible();
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  const cards = page.getByRole('list', { name: 'Contacts' });
  await cards.getByRole('checkbox').first().check();
  const bar = page.getByRole('region', { name: 'Bulk actions' });
  await expect(bar).toContainText('1 selected');
  await expect(bar).toBeInViewport();
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);
  await bar.getByRole('button', { name: 'Clear' }).click();
  await expect(bar).toBeHidden();

  await page.getByRole('button', { name: /^Filters/ }).click();
  const sheet = page.getByRole('dialog', { name: 'Filters' });
  await expect(sheet).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await sheet.getByRole('button', { name: 'Show results' }).click();
  await expect(sheet).toBeHidden();
});
