// Data subject requests (PRD CMP-04, ADR-0059): an Owner logs an erasure request for a contact's
// address, confirms the requester's identity, erases (with re-auth when needed) and finds the
// contact gone and a hidden, erased suppression entry. The Data requests tab and the request
// page pass axe and fit 360 px. Fake providers only; safe to re-run.
import {
  BASE_URL,
  expect,
  expectAccessible,
  expectNoHorizontalOverflow,
  OWNER_STATE,
  SEED,
  test,
} from './fixtures';

test.use({ storageState: OWNER_STATE });
test.setTimeout(120_000);

const HEADERS = { origin: new URL(BASE_URL).origin, 'x-requested-with': 'lga-web' };

async function workspaceIdOf(page: import('@playwright/test').Page): Promise<string> {
  const list = await page.request.get('/api/v1/workspaces');
  expect(list.status()).toBe(200);
  const { data } = (await list.json()) as {
    data: Array<{ workspace: { id: string; slug: string } }>;
  };
  const id = data.find((m) => m.workspace.slug === SEED.workspace)?.workspace.id;
  expect(id, 'seed workspace').toBeTruthy();
  return id!;
}

test('an Owner erases a person after confirming their identity', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once; it erases data');
  const run = Date.now().toString(36);
  const email = `dsar-${run}@erase-me.example`;
  const workspaceId = await workspaceIdOf(page);
  const created = await page.request.post(`/api/v1/workspaces/${workspaceId}/contacts`, {
    data: {
      firstName: 'Erin',
      lastName: `Erase ${run}`,
      email,
      lawfulBasis: 'LEGITIMATE_INTEREST',
    },
    headers: { ...HEADERS, 'idempotency-key': `e2e-dsar-${run}` },
  });
  expect(created.status()).toBe(201);
  const contact = (await created.json()) as { id: string };

  // Log the request on the Data requests tab.
  await page.goto(`/${SEED.workspace}/settings/compliance?tab=requests`);
  await expect(page.getByRole('tab', { name: 'Data requests', selected: true })).toBeVisible();
  await page
    .getByRole('button', { name: /Log (a )?request/ })
    .first()
    .click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/^Erasure/).check();
  await dialog.getByLabel('Email address of the person').fill(email);
  await dialog.getByLabel(/^Notes/).fill('Asked by reply to our first email');
  await dialog.getByRole('button', { name: 'Log request' }).click();
  await expect(dialog).toBeHidden();

  const table = page.getByRole('table', { name: 'Data requests' });
  await expect(table.getByText(email)).toBeVisible();
  // Earlier runs may have left open requests: look at this run's row only.
  const row = table.getByRole('row').filter({ hasText: email });
  await expect(row.getByText(/Due in (29|30) days/)).toBeVisible();
  await row.getByRole('link', { name: email }).click();

  // The request page: identity first, then the preview and the erasure.
  await expect(page.getByRole('heading', { level: 1, name: 'Erasure request' })).toBeVisible();
  const erase = page.getByRole('button', { name: 'Erase this person’s data' });
  await expect(erase).toBeDisabled();
  await page.getByRole('checkbox', { name: /I checked that this request comes from/ }).check();
  await page.getByRole('button', { name: 'Identity confirmed' }).click();
  await expect(page.getByText('What you hold about this address')).toBeVisible();
  await expect(erase).toBeEnabled();

  await erase.click();
  const confirm = page.getByRole('dialog');
  await expect(confirm.getByText(/cannot be undone/)).toBeVisible();
  await confirm.getByRole('button', { name: 'Erase data' }).click();
  const reauth = page.getByRole('dialog', { name: 'Confirm your password' });
  if (await reauth.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await reauth.getByLabel('Password').fill(SEED.password);
    await reauth.getByRole('button', { name: 'Confirm' }).click();
  }
  await expect(page.getByText('Contacts deleted')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Address removed')).toBeVisible();
  await expect(page.getByText('Completed', { exact: true }).first()).toBeVisible();

  // The contact is gone, and the suppression keeps only a hash.
  const gone = await page.request.get(`/api/v1/workspaces/${workspaceId}/contacts/${contact.id}`);
  expect(gone.status()).toBe(404);
  await page.goto(`/${SEED.workspace}/settings/compliance`);
  await page.getByRole('searchbox', { name: 'Search addresses and domains' }).fill(email);
  const suppressions = page.getByRole('table', { name: 'Suppression list' });
  // Retries until the debounced search applies (other erased entries show before it does).
  await expect(suppressions.getByText('Hidden address (erased)')).toHaveCount(1);
  await expect(suppressions.getByText('Erasure request')).toBeVisible();
});

test('the Data requests tab and a request page are accessible and fit the screen', async ({
  page,
}) => {
  const run = Date.now().toString(36);
  const workspaceId = await workspaceIdOf(page);
  // An access request to look at (each viewport logs its own address).
  const res = await page.request.post(`/api/v1/workspaces/${workspaceId}/dsar-requests`, {
    data: {
      type: 'ACCESS',
      email: `look-${run}-${Math.random().toString(36).slice(2, 6)}@dsar.example`,
    },
    headers: {
      ...HEADERS,
      'idempotency-key': `e2e-dsar-look-${run}-${Math.random().toString(36).slice(2)}`,
    },
  });
  expect(res.status()).toBe(201);
  const request = (await res.json()) as { id: string };

  await page.goto(`/${SEED.workspace}/settings/compliance?tab=requests`);
  await expect(page.getByRole('tab', { name: 'Data requests', selected: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Log (a )?request/ }).first()).toBeVisible();
  await expectAccessible(page);
  await expectNoHorizontalOverflow(page);

  await page.goto(`/${SEED.workspace}/settings/compliance/requests/${request.id}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Access request' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Download data (JSON)' })).toBeDisabled();
  await expectAccessible(page);
  await expectNoHorizontalOverflow(page);
});
