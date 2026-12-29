// Sending controls (PRD SND-05, SND-07; P3.5, ADR-0062): the Owner launches a one-lead campaign
// (API: their own healthy mailbox, a verified lead, the fake Copywriter's draft approved), then on the
// campaign page pauses it (with a confirmation), sees why it is paused, resumes it and stops the lead.
// The unsubscribe page never changes state on GET and renders without scripts on every viewport.
// Fake providers only (INTEGRATIONS_MODE=fake), worker running.
import {
  expect,
  expectAccessible,
  expectNoHorizontalOverflow,
  OWNER_STATE,
  SEED,
  test,
} from './fixtures';
import { HEADERS, json, launchedCampaign } from './launched-campaign';

test.setTimeout(180_000);

test.describe('as the Owner', () => {
  test.use({ storageState: OWNER_STATE });

  test('pauses, resumes and stops a lead on the campaign page', async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once; it launches a campaign');
    const run = Date.now().toString(36);
    const { base, campaignId, name, lead } = await launchedCampaign(page, run);

    await page.goto(`/${SEED.workspace}/campaigns/${campaignId}`);
    await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
    const leads = page.getByRole('region', { name: 'Leads' });
    await expect(leads.getByText(lead).first()).toBeVisible();
    await expectAccessible(page);

    // Pause asks first, then shows why the campaign is paused.
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Pause campaign' }).click();
    await expect(page.getByText('Paused by a teammate')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
    await expectAccessible(page);
    const paused = await json<{ status: string; pausedReason: string | null }>(
      await page.request.get(`${base}/campaigns/${campaignId}/setup`, { headers: HEADERS }),
      200,
    );
    expect(paused).toMatchObject({ status: 'PAUSED', pausedReason: 'MANUAL' });

    // Resume passes its checks (healthy mailbox, DNS, footer, standing).
    await page.getByRole('button', { name: 'Resume' }).click();
    await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
    await expect(page.getByText('Paused by a teammate')).toHaveCount(0);

    // Stop the lead: it gets no more emails.
    await leads.getByRole('checkbox', { name: lead }).check();
    await page
      .getByRole('region', { name: 'Bulk actions' })
      .getByRole('button', { name: /Stop/ })
      .click();
    await page.getByRole('dialog').getByRole('button', { name: 'Stop leads' }).click();
    await expect(leads.getByText('Manual stop').first()).toBeVisible();
    const enrollments = await json<{ data: Array<{ status: string; stopReason: string | null }> }>(
      await page.request.get(`${base}/campaigns/${campaignId}/enrollments`, { headers: HEADERS }),
      200,
    );
    expect(enrollments.data[0]).toMatchObject({ status: 'STOPPED', stopReason: 'manual_stop' });
    await expectNoHorizontalOverflow(page);
  });
});

test.describe('campaign progress (SND-08)', () => {
  test.use({ storageState: OWNER_STATE });
  // The seeded active campaign (dev seed `campaigns.brightdesk`; group 25 is hex 0019).
  const SEED_CAMPAIGN = '0195f000-0000-7000-8000-001900000001';

  test('shows per-step progress and upcoming sends on every viewport', async ({ page }) => {
    await page.goto(`/${SEED.workspace}/campaigns/${SEED_CAMPAIGN}`);
    await expect(page.getByText('Sequence progress', { exact: true })).toBeVisible();
    for (const label of ['Waiting', 'Sent', 'Replied', 'Bounced', 'Unsubscribed']) {
      await expect(page.locator('dt', { hasText: label }).first()).toBeVisible();
    }
    await expect(page.getByText('Upcoming sends', { exact: true })).toBeVisible();
    await expectAccessible(page);
    await expectNoHorizontalOverflow(page);
  });
});

test.describe('the unsubscribe page', () => {
  // The browser logs the 400 of the page itself as a console error.
  test.use({ allowedConsole: [/status of 400/] });

  test('an invalid unsubscribe link shows a script-free page and changes nothing', async ({
    page,
  }) => {
    const res = await page.goto('/u/k1.not-a-token.at-all');
    expect(res?.status()).toBe(400);
    expect(res?.headers()['cache-control']).toContain('no-store');
    expect(res?.headers()['content-security-policy']).toContain("default-src 'none'");
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.locator('script')).toHaveCount(0);
    await expectNoHorizontalOverflow(page);
    await expectAccessible(page);
  });
});
