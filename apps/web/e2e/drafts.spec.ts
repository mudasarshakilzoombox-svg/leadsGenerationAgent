// Copywriter drafts (PRD CAM-04, APR-01, APR-03; P3.3, ADR-0058): the campaign's Review step shows
// the drafts panel and launch checks, and the review queue renders its empty and list states on
// every viewport. The full generate → review → submit → approve flow is launch-approval.spec.ts.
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

test('the review queue and the launch panel work on every viewport', async ({ page }) => {
  // Campaigns are listed per project, so the seeded Active campaign is found through the API.
  const list = await page.request.get('/api/v1/workspaces', { headers: HEADERS });
  const { data } = (await list.json()) as {
    data: Array<{ workspace: { id: string; slug: string } }>;
  };
  const ws = data.find((m) => m.workspace.slug === SEED.workspace)!.workspace.id;
  const campaigns = (await (
    await page.request.get(`/api/v1/workspaces/${ws}/campaigns?limit=100`, { headers: HEADERS })
  ).json()) as { data: Array<{ id: string; name: string }> };
  const brightdesk = campaigns.data.find((c) => c.name === 'Brightdesk - Heads of Support')!;
  const campaignUrl = `/${SEED.workspace}/campaigns/${brightdesk.id}`;

  // The review queue: a list, or "All caught up" when nothing waits.
  await page.goto(`${campaignUrl}/review`);
  await expect(page.getByRole('heading', { level: 1, name: 'Review drafts' })).toBeVisible();
  await expect(
    page
      .getByText('All caught up. No drafts waiting.')
      .or(page.getByRole('article', { name: 'Draft' })),
  ).toBeVisible();
  await expect(page.getByRole('group', { name: 'Draft status' })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);

  // The wizard's Review step hosts the drafts panel (an Active campaign has no launch checks).
  await page.goto(`${campaignUrl}/edit?step=review`);
  await expect(page.getByRole('heading', { name: 'First emails' })).toBeVisible();
  await expect(page.getByText(/^Launched /)).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);
});
