// Campaign wizard (PRD CAM-01, CAM-02, CAM-03, CAM-06, CAM-07; P3.2, ADR-0057): an Owner creates
// a Draft, checks and enrolls leads with counts by reason, picks a sender, changes the schedule,
// edits the sequence and reviews it with its launch checks, then archives it so the leads
// are free again. Every viewport checks the wizard for overflow and accessibility.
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

test('the new-campaign page works on every viewport', async ({ page }, testInfo) => {
  // The wizard; Quick start is the default tab (CAM-13).
  await page.goto(`/${SEED.workspace}/campaigns/new?mode=step`);
  await expect(page.getByRole('heading', { level: 1, name: 'New campaign' })).toBeVisible();
  await expect(page.getByLabel('Campaign name')).toBeVisible();
  const hint = page.getByText(/works best on a larger screen/);
  if (testInfo.project.name === 'desktop-chrome') await expect(hint).toBeHidden();
  else await expect(hint).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);
});

test('an Owner builds a draft campaign through the wizard and archives it', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once; it creates a campaign');
  const name = `E2E campaign ${Date.now().toString(36)}`;

  await page.goto(`/${SEED.workspace}/campaigns`);
  await page.getByRole('main').getByRole('link', { name: 'New campaign' }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'New campaign' })).toBeVisible();
  await page.getByText('Step by step', { exact: true }).click();
  await expect(page).toHaveURL(/mode=step/);
  await page.getByLabel('Campaign name').fill(name);
  await expect(page.getByRole('combobox', { name: 'ICP' })).not.toHaveText(/Choose an ICP/);
  await page.getByRole('button', { name: 'Create draft' }).click();

  // Leads: check the tiers, see the counts by reason, enroll when anyone is eligible.
  await expect(page).toHaveURL(/\/campaigns\/[0-9a-f-]+\/edit\?step=leads/);
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  await page.getByRole('button', { name: 'Not scored' }).click();
  await page.getByRole('button', { name: 'Check leads' }).click();
  const preview = page.getByRole('status').filter({ hasText: /can be enrolled/ });
  await expect(preview).toBeVisible();
  const eligible = Number((await preview.textContent())?.match(/(\d+) of/)?.[1] ?? 0);
  if (eligible > 0) {
    await page.getByRole('button', { name: /^Enroll \d+ leads?$/ }).click();
    await expect(page.getByRole('heading', { name: `Enrolled (${eligible})` })).toBeVisible();
  }
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);

  // Senders: the Owner may pick any mailbox; the choice autosaves.
  await page.getByRole('button', { name: 'Next: Senders' }).click();
  await page.getByRole('checkbox').first().check();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Combined capacity' })).toBeVisible();

  // Schedule: add Saturday to the sending days.
  await page.getByRole('button', { name: 'Next: Schedule' }).click();
  await page.getByRole('button', { name: 'Sat' }).click();
  await expect(page.getByRole('button', { name: 'Sat' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await expectAccessible(page);

  // Sequence: the default four steps, add a fifth and save.
  await page.getByRole('button', { name: 'Next: Sequence' }).click();
  await expect(page.getByRole('heading', { level: 3 })).toHaveCount(4);
  await page.getByRole('button', { name: 'Add step' }).click();
  await expect(page.getByRole('heading', { level: 3 })).toHaveCount(5);
  await page.getByRole('button', { name: 'Save sequence' }).click();
  await expect(page.getByRole('button', { name: 'Save sequence' })).toBeDisabled();
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);

  // Review: the summary and the launch checks (launching is launch-approval.spec.ts).
  await page.getByRole('button', { name: 'Next: Review' }).click();
  await expect(
    page.getByText('Intro → Follow-up → Value add → Break-up → Follow-up'),
  ).toBeVisible();
  await expect(page.getByRole('list', { name: 'Launch checks' })).toBeVisible();

  // The Draft is listed, then archived so its leads are free for other campaigns.
  await page.goto(`/${SEED.workspace}/campaigns`);
  const row = page.getByRole('row').filter({ hasText: name });
  await expect(row).toContainText('Draft');
  await row.getByText(name).click();
  await page.getByRole('link', { name: 'Edit' }).click();
  await page.getByRole('button', { name: 'Review' }).click();
  await page.getByRole('button', { name: 'Archive' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Archive' }).click();
  await expect(page).toHaveURL(new RegExp(`/${SEED.workspace}/campaigns$`));
});
