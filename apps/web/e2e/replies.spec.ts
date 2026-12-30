// The inbox (PRD INB-01 to INB-05; ADR-0065, ADR-0066).
// 1. The seeded conversation on every viewport: category, category menu, the confirmation before an
//    unsubscribe. Only the desktop run changes it, and puts it back.
// 2. A real round trip in fake mode, on a desktop and on a 360 px phone: a campaign email goes out,
//    a positive reply comes in, and a person sends the edited suggestion in under two minutes.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import {
  expect,
  expectAccessible,
  expectNoHorizontalOverflow,
  OWNER_STATE,
  SEED,
  test,
} from './fixtures';
import { HEADERS, json, launchedCampaign, until } from './launched-campaign';

test.use({ storageState: OWNER_STATE });

test('a classified reply can be read and corrected', async ({ page }, info) => {
  await page.goto(`/${SEED.workspace}/inbox`);
  await expect(page.getByRole('button', { name: 'Needs attention' })).toBeVisible();
  await page.getByRole('button', { name: 'All', exact: true }).click();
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

  // Done takes it out of "Needs attention"; Reopen brings it back.
  const row = page.getByRole('button', { name: /Response times at Globex/ });
  await page.getByRole('button', { name: 'Needs attention' }).click();
  await expect(row).toBeVisible();
  await page.getByRole('button', { name: 'Mark done' }).click();
  await expect(row).toBeHidden();
  await page.getByRole('button', { name: 'Reopen' }).click();
  await expect(row).toBeVisible();

  await card.getByRole('button', { name: 'Change category' }).click();
  await page.getByRole('menuitem', { name: 'Meeting request' }).click();
  await expect(card).toContainText('Confirmed by a person');
});

const BOOKING_URL = 'https://cal.example/olivia/intro';
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

test.describe('answering a positive reply', () => {
  test.setTimeout(600_000);
  // Chromium says so for every email frame: scripts cannot run there (01-frontend §10).
  test.use({ allowedConsole: [/Blocked script execution in 'about:srcdoc'/] });

  test('the edited suggestion goes out from the same mailbox in under two minutes', async ({
    page,
  }, info) => {
    test.skip(info.project.name === 'iphone-14', 'the phone run is pixel-7, at 360 px');
    const phone = info.project.name === 'pixel-7';
    if (phone) await page.setViewportSize({ width: 360, height: 740 });
    const run = `${phone ? 'p' : 'd'}${Date.now().toString(36)}`;
    const { base, campaignId, mailboxId, lead } = await launchedCampaign(page, run, {
      sendWindow: { days: [1, 2, 3, 4, 5, 6, 7], start: '00:00', end: '23:59' },
    });
    await json(
      await page.request.put(`${base}/booking-link`, {
        data: { url: BOOKING_URL },
        headers: HEADERS,
      }),
      200,
    );

    // The campaign email goes out, and the mailbox has had its first sync.
    const sent = await until(
      async () =>
        json<{ data: Array<{ id: string; conversationId: string }> }>(
          await page.request.get(`${base}/sent?campaign=${campaignId}`, { headers: HEADERS }),
          200,
        ),
      (p) => p.data.length > 0,
      'the campaign email to be sent',
      180_000,
    );
    await until(
      async () =>
        json<{ items: Array<{ id: string; lastSyncedAt: string | null }> }>(
          await page.request.get(`${base}/mailboxes`, { headers: HEADERS }),
          200,
        ),
      (m) => Boolean(m.items.find((x) => x.id === mailboxId)?.lastSyncedAt),
      'the first inbox sync',
      180_000,
    );

    // The person answers; the next sync reads and classifies it.
    const { id: messageId, conversationId } = sent.data[0]!;
    execFileSync(
      process.execPath,
      ['dist/cli.js', 'dev:inbound', '--message', messageId, '--kind', 'reply'],
      { cwd: path.resolve(process.cwd(), '../worker'), stdio: 'pipe' },
    );
    await until(
      async () =>
        json<{ data: Array<{ id: string }> }>(
          await page.request.get(`${base}/conversations?filter=needs_attention`, {
            headers: HEADERS,
          }),
          200,
        ),
      (p) => p.data.some((c) => c.id === conversationId),
      'the reply to arrive in Needs attention',
      300_000,
    );

    // From here a person works: open, read, edit, send.
    let imageLoads = 0;
    await page.route('https://images.example/**', (route) => {
      imageLoads += 1;
      return route.fulfill({ contentType: 'image/gif', body: PIXEL });
    });
    const startedAt = Date.now();
    await page.goto(`/${SEED.workspace}/inbox`);
    await page.getByRole('button', { name: new RegExp(lead) }).click();
    const thread = page.getByRole('region', { name: 'Conversation', exact: true });
    await expect(
      thread.getByRole('region', { name: 'What this reply means' }).first(),
    ).toBeVisible();
    const box = page.getByRole('textbox', { name: 'Reply' });
    await expect(box).toHaveValue(new RegExp(BOOKING_URL.replaceAll('/', '\\/')));
    await expect(page.getByText('Suggested by AI. Check it before you send it.')).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await info.attach('suggestion', { body: await page.screenshot(), contentType: 'image/png' });

    // Axe cannot run inside the email frame (no scripts there, on purpose): check the text view.
    if (!phone) await thread.getByRole('button', { name: 'Show as text' }).click();
    await expect(page.locator('iframe[title^="Message from"]')).toHaveCount(0);
    await expectAccessible(page);

    const extra = `Tuesday morning works well for me (${run}).`;
    await box.fill(`${await box.inputValue()}\n\n${extra}`);
    await page.getByRole('button', { name: 'Send reply' }).click();
    await expect(box).toHaveValue('');
    await expect(thread.getByText(extra)).toBeVisible();
    await expect(thread.getByText('Sending…')).toHaveCount(0, { timeout: 60_000 });
    await expect(thread.getByText(extra)).toHaveCount(1);
    await expect(thread.getByText(/Not sent/)).toHaveCount(0);
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    info.annotations.push({ type: 'positive reply answered', description: `${seconds} s` });
    expect(seconds).toBeLessThan(120);

    // It left from the mailbox that received the reply, once, and the thread needs nothing now.
    const detail = await json<{
      mailbox: { id: string };
      messages: Array<{ direction: string; bodyText: string | null }>;
    }>(
      await page.request.get(`${base}/conversations/${conversationId}`, { headers: HEADERS }),
      200,
    );
    expect(detail.mailbox.id).toBe(mailboxId);
    expect(
      detail.messages.filter((m) => m.direction === 'OUTBOUND' && m.bodyText?.includes(extra)),
    ).toHaveLength(1);
    const attention = await json<{ data: Array<{ id: string }> }>(
      await page.request.get(`${base}/conversations?filter=needs_attention`, { headers: HEADERS }),
      200,
    );
    expect(attention.data.map((c) => c.id)).not.toContain(conversationId);

    // Remote images load only after a click (01-frontend §10).
    await thread.getByRole('button', { name: 'Show formatted' }).first().click();
    const email = page.frameLocator('iframe[title^="Message from"]').first();
    await expect(email.getByText(/This sounds interesting/)).toBeVisible();
    expect(imageLoads).toBe(0);
    await thread.getByRole('link', { name: 'Show images' }).click();
    await expect.poll(() => imageLoads).toBeGreaterThan(0);
    await expect(email.getByText(/This sounds interesting/)).toBeVisible();
    await expectNoHorizontalOverflow(page);

    // The bell told the mailbox owner about the reply, and opens the thread (NOT-01).
    // On a phone the open thread covers the top bar.
    if (phone) await page.getByRole('button', { name: 'Back to conversations' }).click();
    await page.getByRole('button', { name: /^Notifications/ }).click();
    const bell = page.getByRole('dialog', { name: 'Notifications' });
    const notice = bell.getByRole('link').filter({ hasText: lead }).first();
    await expect(notice).toBeVisible();
    await expectAccessible(page);
    await notice.click();
    await expect(page).toHaveURL(new RegExp(`c=${conversationId}`));
    await expect(bell).toBeHidden();

    // They agreed to meet: log it from the thread, then change and cancel it there (MTG-02).
    await thread.getByRole('button', { name: 'Log meeting' }).click();
    const dialog = page.getByRole('dialog', { name: 'Log a meeting' });
    const nextMonth = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    await dialog.getByLabel('Date').fill(nextMonth);
    await dialog.getByLabel('Start time').fill('10:30');
    await expectNoHorizontalOverflow(page);
    await expectAccessible(page);
    await info.attach('log-meeting', { body: await page.screenshot(), contentType: 'image/png' });
    await dialog.getByRole('button', { name: 'Log meeting' }).click();
    await expect(dialog).toBeHidden();
    const planned = thread.getByRole('list', { name: 'Planned meetings' });
    await expect(planned).toContainText('10:30');
    const stage = async () =>
      (
        await json<{ context: { stage: string } | null }>(
          await page.request.get(`${base}/conversations/${conversationId}`, { headers: HEADERS }),
          200,
        )
      ).context?.stage;
    expect(await stage()).toBe('MEETING_BOOKED');
    await planned.getByRole('button', { name: /^Cancel meeting/ }).click();
    await page
      .getByRole('dialog', { name: 'Cancel this meeting?' })
      .getByRole('button', { name: 'Cancel meeting' })
      .click();
    await expect(planned).toBeHidden();
    // The open dialog hides the page behind it from role queries, so the list can look gone early.
    await expect.poll(stage).not.toBe('MEETING_BOOKED');
  });
});
