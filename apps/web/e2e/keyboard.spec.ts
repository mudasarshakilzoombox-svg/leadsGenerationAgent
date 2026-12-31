// The main journeys with the keyboard alone (P6.2, PRD §9.1, WCAG 2.2 AA): sign in, website to
// active ICP, campaign wizard, draft review and launch, reading and answering a reply, logging a
// meeting. No test here uses the mouse after its page has opened. Worker running, fake mode.
import { expect, OWNER_STATE, SEED, test } from './fixtures';
import { Keyboard } from './keyboard';
import { enrolledCampaign } from './launched-campaign';

test.setTimeout(180_000);
test.beforeEach(({}, info) => {
  test.skip(info.project.name !== 'desktop-chrome', 'a keyboard needs one viewport');
});

const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

test('sign in', async ({ page }) => {
  const kb = new Keyboard(page);
  await page.goto('/login');
  await kb.type(page.getByLabel('Work email'), SEED.owner);
  await kb.type(page.getByLabel('Password', { exact: true }), SEED.password);
  await kb.press('Enter');
  await page.waitForURL(`**/${SEED.workspace}`);

  // The first Tab of a page offers to skip the navigation.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
  await kb.press('Tab');
  await expect(page.getByRole('link', { name: /skip to/i })).toBeFocused();
  await kb.press('Enter');
  await kb.press('Tab');
  expect(
    await page.evaluate(() => document.querySelector('main')!.contains(document.activeElement)),
  ).toBe(true);
  kb.verify();
});

test('website to active ICP', async ({ page }) => {
  const kb = new Keyboard(page);
  await page.goto('/login');
  await kb.enter(page.getByRole('link', { name: 'Continue with Google' }));
  // The fake identity provider's page is not part of the product.
  await page.locator('input[name="email"]').fill(`e2e-keys-${uid()}@example.test`);
  await page.locator('input[name="email"]').press('Enter');
  await page.waitForURL('**/workspaces');

  await kb.type(page.getByLabel('Workspace name'), `Keys ${uid()}`);
  await kb.type(
    page.getByLabel('Company website (optional)'),
    'https://northwind-analytics.example',
  );
  await kb.enter(page.getByRole('button', { name: 'Create workspace' }));
  await page.waitForURL(/\/onboarding$/);
  await kb.enter(page.getByRole('button', { name: 'Analyze website' }));
  await page.waitForURL(/\/onboarding\?profile=/);
  const looksRight = page.getByRole('button', { name: 'Looks right' });
  await expect(looksRight).toBeEnabled({ timeout: 120_000 });
  await kb.enter(looksRight);

  const firstIcp = page.getByRole('radio').first();
  await expect(firstIcp).toBeVisible({ timeout: 120_000 });
  await kb.to(firstIcp);
  await kb.press('Space');
  await expect(firstIcp).toBeChecked();
  await kb.enter(page.getByRole('button', { name: 'Continue' }));
  await kb.enter(page.getByRole('button', { name: 'Activate this ICP' }));
  await expect(page.getByRole('heading', { name: 'Your first ICP is live' })).toBeVisible();
  kb.verify();
});

test.describe('as the Owner', () => {
  test.use({ storageState: OWNER_STATE });

  test('campaign wizard: basics, then every step', async ({ page }) => {
    const kb = new Keyboard(page);
    await page.goto(`/${SEED.workspace}/campaigns/new?mode=step`);
    await kb.type(page.getByLabel('Campaign name'), `Keys ${uid()}`);
    // The ICP menu opens, moves and closes with the keyboard, and gives the focus back.
    const icp = page.getByRole('combobox', { name: 'ICP' });
    await kb.to(icp);
    await kb.press('Enter');
    await expect(page.getByRole('listbox')).toBeVisible();
    await kb.press('Escape');
    await expect(icp).toBeFocused();
    await kb.enter(page.getByRole('button', { name: /^(Next|Create)/ }));
    await page.waitForURL(/\/edit\?step=leads/);
    for (const step of ['Senders', 'Schedule', 'Sequence', 'Review']) {
      await kb.enter(page.getByRole('button', { name: `Next: ${step}` }));
      await expect(page.locator('[aria-current="step"]')).toContainText(step);
    }
    kb.verify();
  });

  test('draft review, approval and launch', async ({ page }) => {
    const kb = new Keyboard(page);
    const { campaignId, name } = await enrolledCampaign(page, `k${Date.now().toString(36)}`);
    await page.goto(`/${SEED.workspace}/campaigns/${campaignId}/edit?step=review`);
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();

    const generate = page.getByRole('button', { name: /Generate drafts/ });
    await kb.enter(generate);
    const confirm = page.getByRole('dialog');
    await expect(confirm.getByText(/1 first email for 1 credit/)).toBeVisible();
    await kb.staysIn(confirm);
    // Escape closes it, changes nothing and gives the focus back to its button.
    await kb.press('Escape');
    await expect(confirm).toBeHidden();
    await expect(generate).toBeFocused();
    await kb.press('Enter');
    await kb.enter(confirm.getByRole('button', { name: /Generate for 1 credit/ }));
    const review = page.getByRole('link', { name: /Review drafts \(1\)/ });
    await expect(review).toBeVisible({ timeout: 60_000 });
    await kb.enter(review);

    await expect(page.getByRole('article', { name: 'Draft' })).toBeVisible();
    await kb.enter(page.getByRole('button', { name: /^Approve\b(?! all| \d)/ }));
    await expect(page.getByText('All caught up. No drafts waiting.')).toBeVisible();
    await kb.enter(page.getByRole('link', { name: 'Go to launch' }));

    await expect(page.getByRole('list', { name: 'Launch checks' })).toBeVisible();
    const launch = page.getByRole('button', { name: 'Launch', exact: true });
    await expect(launch).toBeEnabled({ timeout: 30_000 });
    await kb.enter(launch);
    await kb.enter(page.getByRole('dialog').getByRole('button', { name: /^Launch/ }));
    await expect(page.getByText(/^Launched /)).toBeVisible({ timeout: 30_000 });
    kb.verify();
  });

  test('read a reply and write the answer', async ({ page }) => {
    const kb = new Keyboard(page);
    await page.goto(`/${SEED.workspace}/inbox`);
    await kb.enter(page.getByRole('button', { name: 'All', exact: true }));
    await kb.enter(page.getByRole('button', { name: /Response times at Globex/ }));
    const card = page.getByRole('region', { name: 'What this reply means' });
    await expect(card).toBeVisible();

    // A menu, then a dialog opened from it: Escape leads back to where the person was.
    const change = card.getByRole('button', { name: 'Change category' });
    await kb.enter(change);
    await expect(page.getByRole('menu')).toBeVisible();
    await kb.press('Escape');
    await expect(change).toBeFocused();
    await kb.press('Enter');
    await page.keyboard.type('Unsub');
    await kb.press('Enter');
    const ask = page.getByRole('dialog', { name: 'Unsubscribe this person?' });
    await expect(ask).toBeVisible();
    await kb.staysIn(ask, 6);
    await kb.press('Escape');
    await expect(ask).toBeHidden();
    await expect(change).toBeFocused();

    // Written and ready to send; sending itself is covered by replies.spec.ts.
    await kb.type(page.getByRole('textbox', { name: 'Reply' }), 'Thursday at 14:00 works for me.');
    await kb.to(page.getByRole('button', { name: /^Send/ }));
    kb.verify();
  });

  test('log a meeting and cancel it', async ({ page }) => {
    const kb = new Keyboard(page);
    const note = `Keys ${uid()}`;
    await page.goto(`/${SEED.workspace}/meetings`);
    await kb.enter(page.getByRole('button', { name: 'Log meeting' }));
    const who = page.getByRole('dialog', { name: 'Who is the meeting with?' });
    await kb.enter(who.getByRole('list', { name: 'Contacts' }).getByRole('button').first());
    const dialog = page.getByRole('dialog', { name: 'Log a meeting' });
    await kb.to(dialog.getByLabel('Date'));
    const day = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10).split('-');
    // The date field takes digits part by part, in the order of the browser's language.
    await page.keyboard.type(`${day[1]}${day[2]}${day[0]}`);
    await kb.to(dialog.getByLabel('Start time'));
    await page.keyboard.type('0200PM');
    await kb.type(dialog.getByLabel('Notes (optional)'), note);
    await kb.enter(dialog.getByRole('button', { name: 'Log meeting' }));
    await expect(dialog).toBeHidden();

    const card = page.getByRole('listitem').filter({ hasText: note });
    await expect(card).toContainText('2:00 PM');
    await kb.enter(card.getByRole('button', { name: /^Cancel meeting/ }));
    await kb.enter(
      page
        .getByRole('dialog', { name: 'Cancel this meeting?' })
        .getByRole('button', { name: 'Cancel meeting' }),
    );
    await expect(card).toBeHidden();
    kb.verify();
  });
});
