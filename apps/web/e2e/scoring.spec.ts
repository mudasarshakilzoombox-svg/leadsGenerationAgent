// Lead scoring (PRD SCO-02, SCO-03, SCO-05, P2.8, ADR-0052): a scored contact explains its score
// with reasons; an Owner overrides the tier with a reason and clears it again; Find Leads sorts by
// score and adds selected leads to a new list. Fake providers only; the worker scores seed leads.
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

test('an Owner reads the score reasons, overrides the tier and clears it', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once; it changes a shared lead');
  const list = await page.request.get('/api/v1/workspaces', { headers: HEADERS });
  const { data } = (await list.json()) as {
    data: Array<{ workspace: { id: string; slug: string } }>;
  };
  const workspaceId = data.find((m) => m.workspace.slug === SEED.workspace)?.workspace.id;
  expect(workspaceId, 'seed workspace').toBeTruthy();
  const leads = await page.request.get(`/api/v1/workspaces/${workspaceId}/leads?sort=score`, {
    headers: HEADERS,
  });
  expect(leads.status()).toBe(200);
  const top = ((await leads.json()) as { data: Array<{ contact: { id: string } }> }).data[0];
  expect(top, 'a seed lead').toBeTruthy();

  await page.goto(`/${SEED.workspace}/contacts/${top!.contact.id}`);
  const card = page.getByRole('region', { name: /^Score for / }).first();
  // Seed leads are scored by the worker shortly after it starts; the card polls until then.
  await expect(card.getByRole('list', { name: 'Score reasons' })).toBeVisible({ timeout: 60_000 });
  await expect(card.getByText(/% of the score\)/).first()).toBeVisible();

  await card.getByRole('button', { name: 'Override tier' }).click();
  const dialog = page.getByRole('dialog', { name: 'Override tier' });
  await dialog.getByLabel('Reason').fill('Met them at a trade fair');
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Set tier' }).click();
  await expect(dialog).toBeHidden();
  await expect(card.getByText(/Met them at a trade fair/)).toBeVisible();
  await expect(card.getByText('Overridden')).toBeVisible();

  await card.getByRole('button', { name: 'Clear override' }).click();
  await expect(card.getByRole('button', { name: 'Override tier' })).toBeVisible();
  await expect(card.getByText('Overridden')).toBeHidden();
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);
});

test('Find Leads sorts by score and adds selected leads to a new list', async ({
  page,
}, testInfo) => {
  const run = `${testInfo.project.name}-${Date.now().toString(36)}`;
  await page.goto(`/${SEED.workspace}/find-leads`);
  await expect(page.getByRole('heading', { level: 1, name: 'Find Leads' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Sort leads' }).click();
  await page.getByRole('option', { name: 'Highest score' }).click();
  await expect(page.getByRole('combobox', { name: 'Sort leads' })).toContainText('Highest score');

  const mobile = testInfo.project.name !== 'desktop-chrome';
  if (mobile) {
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('list', { name: 'Leads' }).getByRole('checkbox').first().check();
  } else {
    await page
      .getByRole('checkbox', { name: /^Select (?!all)/ })
      .first()
      .check();
  }
  const bar = page.getByRole('region', { name: 'Bulk actions' });
  await expect(bar).toContainText('1 selected');
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);

  await bar.getByRole('button', { name: 'Add to list' }).click();
  const toList = page.getByRole('dialog', { name: /Add 1 lead to a list/ });
  await toList.getByRole('combobox', { name: 'List' }).click();
  await page.getByRole('option', { name: 'New list…' }).click();
  await toList.getByLabel('New list name').fill(`Scored ${run}`);
  await toList.getByRole('button', { name: 'Add to list' }).click();
  await expect(page.getByText(new RegExp(`1 lead added to Scored ${run}`))).toBeVisible();
  await expect(bar).toBeHidden();

  await page.goto(`/${SEED.workspace}/lead-lists`);
  // Tables become cards on phones; check the copy that is shown.
  await expect(page.locator('a:visible', { hasText: `Scored ${run}` }).first()).toBeVisible();
});
