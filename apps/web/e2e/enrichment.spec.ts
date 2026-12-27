// Enrichment (PRD ENR-02 AC2, ENR-04 basic, P2.6, ADR-0050): homepage facts for a company on a
// built-in fixture site, each with its source link; a fact removed by hand; the email status
// badge and its hint on the contact; the auto-verify setting. Fake providers only.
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

test('an Owner finds homepage facts with sources, removes one, and sees the email status', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once; it spends credits');
  const run = Date.now().toString(36);

  // A contact at a company whose website is a built-in fixture site (fake mode).
  const list = await page.request.get('/api/v1/workspaces');
  expect(list.status()).toBe(200);
  const { data } = (await list.json()) as {
    data: Array<{ workspace: { id: string; slug: string } }>;
  };
  const workspaceId = data.find((m) => m.workspace.slug === SEED.workspace)?.workspace.id;
  expect(workspaceId, 'seed workspace').toBeTruthy();
  const created = await page.request.post(`/api/v1/workspaces/${workspaceId}/contacts`, {
    data: {
      firstName: 'Enr',
      lastName: `Facts ${run}`,
      companyName: `Pinecrest ${run}`,
      companyWebsite: 'pinecrest-accounting.example',
      lawfulBasis: 'LEGITIMATE_INTEREST',
    },
    headers: { ...HEADERS, 'idempotency-key': `e2e-enrichment-${run}` },
  });
  expect(created.status()).toBe(201);
  const contact = (await created.json()) as {
    id: string;
    company: { id: string; name: string } | null;
  };
  expect(contact.company).not.toBeNull();
  const company = contact.company!;

  // Contact detail: the status badge explains itself (ENR-02 AC2).
  await page.goto(`/${SEED.workspace}/contacts/${contact.id}`);
  await expect(page.getByRole('heading', { level: 1, name: `Enr Facts ${run}` })).toBeVisible();
  await expect(page.getByText('Not checked yet.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Find email' })).toBeVisible();

  // Company detail. Companies are deduped by domain, so on a re-used database the company may
  // already be researched (cached for 90 days, nothing charged): then only the manual path runs.
  const before = await page.request.get(
    `/api/v1/workspaces/${workspaceId}/companies/${company.id}/facts`,
  );
  const { outcome } = (await before.json()) as { outcome: string | null };
  await page.goto(`/${SEED.workspace}/companies/${company.id}`);
  await expect(page.getByRole('heading', { level: 1, name: company.name })).toBeVisible();
  const facts = page.getByRole('list', { name: 'Homepage facts' });
  if (outcome === null) {
    // Find homepage facts (2 credits, only when facts are found).
    await page.getByRole('button', { name: 'Find facts', exact: true }).click();
    const confirm = page.getByRole('dialog');
    await expect(confirm.getByText(/only when facts are found/)).toBeVisible();
    await confirm.getByRole('button', { name: 'Find facts', exact: true }).click();
    await expect(facts.getByRole('listitem').first()).toBeVisible({ timeout: 30_000 });
    const found = await facts.getByRole('listitem').count();
    expect(found).toBeLessThanOrEqual(3);
    for (const link of await facts.getByRole('link').all()) {
      await expect(link).toHaveAttribute('href', /^https:\/\/pinecrest-accounting\.example\//);
    }
    await expectAccessible(page);
  }

  // A fact added by hand needs a source link (ENR-04 AC3), and can be removed again.
  const statement = `Runs a client portal for year-end filings (${run}).`;
  await page.getByRole('button', { name: 'Add fact' }).click();
  const add = page.getByRole('dialog', { name: 'Add a fact' });
  await add.getByLabel('Fact').fill(statement);
  await add.getByLabel('Source link').fill('https://pinecrest-accounting.example/portal');
  await add.getByRole('button', { name: 'Add fact' }).click();
  await expect(add).toBeHidden();
  const mine = facts.getByRole('listitem').filter({ hasText: statement });
  await expect(mine).toBeVisible();
  await expect(mine.getByText(/Added by hand/)).toBeVisible();
  await mine.getByRole('button', { name: /^Remove fact:/ }).click();
  await expect(mine).toHaveCount(0);

  // Phones: no sideways scroll on the company with its facts.
  await page.setViewportSize({ width: 360, height: 800 });
  await expectNoHorizontalOverflow(page);
});

test('the auto-verify setting is on by default and explains its cost', async ({ page }) => {
  await page.goto(`/${SEED.workspace}/settings`);
  const box = page.getByRole('checkbox', { name: /Verify new contacts automatically/ });
  await expect(box).toBeChecked();
  await expect(page.getByText(/1 credit per email/)).toBeVisible();
  await expectNoHorizontalOverflow(page);
});
