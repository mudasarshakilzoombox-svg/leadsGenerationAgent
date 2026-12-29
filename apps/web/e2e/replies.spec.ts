// Classified replies (PRD INB-02, INB-03; P4.1, ADR-0065) on the seeded conversation: the category
// with its confidence and summary, the category menu, and the confirmation before an unsubscribe,
// on every viewport. Only the desktop run changes the category, and puts it back.
import {
  expect,
  expectAccessible,
  expectNoHorizontalOverflow,
  OWNER_STATE,
  SEED,
  test,
} from './fixtures';

test.use({ storageState: OWNER_STATE });

test('a classified reply can be read and corrected', async ({ page }, info) => {
  await page.goto(`/${SEED.workspace}/inbox`);
  await expect(page.getByRole('button', { name: 'Needs reply' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Needs review' })).toBeVisible();
  await page.getByRole('button', { name: /Response times at Globex/ }).click();

  const card = page.getByRole('region', { name: 'What this reply means' });
  await expect(card).toContainText('Wants to meet on Thursday.');
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);

  // An unsubscribe is asked for twice, and canceling changes nothing.
  await card.getByRole('button', { name: 'Change category' }).click();
  await page.getByRole('menuitem', { name: 'Unsubscribe' }).click();
  const dialog = page.getByRole('dialog', { name: 'Unsubscribe this person?' });
  await expect(dialog).toContainText('cannot undo');
  await expectAccessible(page);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();

  // The other viewports share this conversation: one of them edits it.
  if (info.project.name !== 'desktop-chrome') return;
  await card.getByRole('button', { name: 'Change category' }).click();
  await page.getByRole('menuitem', { name: 'Question', exact: true }).click();
  await expect(card).toContainText('was meeting request');
  await expect(page.getByText('This reply is waiting for your answer.')).toBeVisible();

  await page.getByRole('button', { name: 'Needs reply' }).click();
  await expect(page.getByRole('button', { name: /Response times at Globex/ })).toBeVisible();
  await page.getByRole('button', { name: 'Mark done' }).click();
  await expect(page.getByText('This reply is waiting for your answer.')).toBeHidden();

  await card.getByRole('button', { name: 'Change category' }).click();
  await page.getByRole('menuitem', { name: 'Meeting request' }).click();
  await expect(card).toContainText('Confirmed by a person');
});
