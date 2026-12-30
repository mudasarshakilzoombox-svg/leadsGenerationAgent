// Meetings and notifications (PRD MTG-02, NOT-01, NOT-02; ADR-0067) on every viewport.
// The meeting logged from a reply is in replies.spec.ts, which has a real reply.
import {
  expect,
  expectAccessible,
  expectNoHorizontalOverflow,
  OWNER_STATE,
  SEED,
  test,
} from './fixtures';

test.use({ storageState: OWNER_STATE });

/** Meetings are at most two years ahead. */
const nextMonth = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);

test('a meeting can be logged, changed and canceled', async ({ page }, info) => {
  const note = `Intro call ${info.project.name} ${Date.now().toString(36)}`;
  await page.goto(`/${SEED.workspace}/meetings`);
  await page.getByRole('button', { name: 'Log meeting' }).click();
  await page
    .getByRole('dialog', { name: 'Who is the meeting with?' })
    .getByRole('list', { name: 'Contacts' })
    .getByRole('button')
    .first()
    .click();
  const dialog = page.getByRole('dialog', { name: 'Log a meeting' });
  await dialog.getByRole('button', { name: 'Log meeting' }).click();
  await expect(dialog.getByText('Choose a date.')).toBeVisible();
  await dialog.getByLabel('Date').fill(nextMonth);
  await dialog.getByLabel('Start time').fill('14:00');
  await dialog.getByLabel('Notes (optional)').fill(note);
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Log meeting' }).click();
  await expect(dialog).toBeHidden();

  const card = page.getByRole('listitem').filter({ hasText: note });
  await expect(card).toContainText('2:00 PM');
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);
  await info.attach('meetings', { body: await page.screenshot(), contentType: 'image/png' });

  await card.getByRole('button', { name: /^Change meeting/ }).click();
  const change = page.getByRole('dialog', { name: 'Change meeting' });
  await expect(change.getByLabel('Start time')).toHaveValue('14:00');
  await change.getByLabel('Start time').fill('15:15');
  await change.getByRole('button', { name: 'Save changes' }).click();
  await expect(card).toContainText('3:15 PM');
  await expect(card).toContainText('Rescheduled');

  await card.getByRole('button', { name: /^Cancel meeting/ }).click();
  await page
    .getByRole('dialog', { name: 'Cancel this meeting?' })
    .getByRole('button', { name: 'Cancel meeting' })
    .click();
  await expect(card).toBeHidden();
  await page.getByRole('tab', { name: 'Past' }).click();
  await expect(card).toContainText('Canceled');
});

test('the bell opens, and leads to the email settings', async ({ page }, info) => {
  await page.goto(`/${SEED.workspace}/meetings`);
  await page.getByRole('button', { name: /^Notifications/ }).click();
  const bell = page.getByRole('dialog', { name: 'Notifications' });
  await expect(
    bell.getByText('Nothing yet').or(bell.getByRole('list', { name: 'Notifications' })),
  ).toBeVisible();
  await expectAccessible(page);
  await info.attach('bell', { body: await page.screenshot(), contentType: 'image/png' });
  await bell.getByRole('link', { name: 'Email settings' }).click();
  await expect(bell).toBeHidden();

  const digest = page.getByRole('checkbox', { name: /Daily summary/ });
  await expect(digest).toBeVisible();
  await expect(page.getByRole('checkbox', { name: /Mailbox problems/ })).toBeDisabled();
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);
  await info.attach('preferences', { body: await page.screenshot(), contentType: 'image/png' });

  // The viewports share this person: one of them changes a choice, and puts it back.
  if (info.project.name !== 'desktop-chrome') return;
  for (const on of [false, true]) {
    const saved = page.waitForResponse(
      (r) => r.request().method() === 'PATCH' && r.url().endsWith('/notification-preferences'),
    );
    await digest.click();
    await expect(digest).toBeChecked({ checked: on });
    expect((await saved).status()).toBe(200);
  }
  await page.reload();
  await expect(digest).toBeChecked();
});
