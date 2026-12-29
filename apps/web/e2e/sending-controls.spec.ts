// Sending controls (PRD SND-05, SND-07; P3.5, ADR-0062): the Owner launches a one-lead campaign
// (API: their own healthy mailbox, a verified lead, the fake Copywriter's draft approved), then on the
// campaign page pauses it (with a confirmation), sees why it is paused, resumes it and stops the lead.
// The unsubscribe page never changes state on GET and renders without scripts on every viewport.
// Fake providers only (INTEGRATIONS_MODE=fake), worker running.
import type { APIRequestContext, Page } from '@playwright/test';
import {
  BASE_URL,
  expect,
  expectAccessible,
  expectNoHorizontalOverflow,
  OWNER_STATE,
  SEED,
  test,
} from './fixtures';

test.setTimeout(180_000);

const HEADERS = { origin: new URL(BASE_URL).origin, 'x-requested-with': 'lga-web' };

async function json<T>(res: Awaited<ReturnType<APIRequestContext['get']>>, status: number) {
  expect(res.status(), await res.text()).toBe(status);
  return (await res.json()) as T;
}

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, what: string) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** An Active one-lead campaign of the Owner's, launched through the API. */
async function launchedCampaign(page: Page, run: string) {
  const api = page.request;
  const { data } = await json<{ data: Array<{ workspace: { id: string; slug: string } }> }>(
    await api.get('/api/v1/workspaces', { headers: HEADERS }),
    200,
  );
  const ws = data.find((m) => m.workspace.slug === SEED.workspace)!.workspace.id;
  const base = `/api/v1/workspaces/${ws}`;
  const campaigns = await json<{ data: Array<{ id: string; name: string }> }>(
    await api.get(`${base}/campaigns?limit=100`, { headers: HEADERS }),
    200,
  );
  const seeded = campaigns.data.find((c) => c.name.startsWith('Brightdesk'))!;
  const seededSetup = await json<{ businessProfile: { id: string }; icp: { id: string } }>(
    await api.get(`${base}/campaigns/${seeded.id}/setup`, { headers: HEADERS }),
    200,
  );

  // A mailbox on a domain whose SPF, DKIM and DMARC pass in the fake DNS.
  const connected = await api.post(`${base}/mailboxes`, {
    data: {
      preset: 'gmail',
      emailAddress: `olivia.${run}@healthy-ctl-${run}.test`,
      smtp: { host: 'smtp.gmail.com', port: 465, security: 'TLS' },
      imap: { host: 'imap.gmail.com', port: 993, security: 'TLS' },
      username: `olivia.${run}@healthy-ctl-${run}.test`,
      password: `fake_ok_${run}`,
    },
    headers: HEADERS,
  });
  expect(connected.ok(), await connected.text()).toBe(true);
  const mailbox = (await connected.json()) as { id: string; sendingDomainId: string | null };
  const dns = await api.post(`${base}/sending-domains/${mailbox.sendingDomainId}/check`, {
    headers: HEADERS,
  });
  expect(dns.ok(), await dns.text()).toBe(true);

  const lead = `Ravi Controls ${run}`;
  const contact = await json<{ id: string }>(
    await api.post(`${base}/contacts`, {
      data: {
        firstName: 'Ravi',
        lastName: `Controls ${run}`,
        email: `valid.ravi.${run}@controls-${run}.example`, // "valid…" = valid in the fake verifier
        title: 'Head of Support',
        companyName: `Controlco ${run}`,
        country: 'GB',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        icpId: seededSetup.icp.id,
      },
      headers: { ...HEADERS, 'idempotency-key': `e2e-controls-contact-${run}` },
    }),
    201,
  );
  await until(
    async () =>
      json<{ emailStatus: string }>(
        await api.get(`${base}/contacts/${contact.id}`, { headers: HEADERS }),
        200,
      ),
    (c) => c.emailStatus === 'VALID',
    'the email to be verified',
  );

  const name = `E2E controls ${run}`;
  const created = await api.post(`${base}/campaigns`, {
    data: { name, businessProfileId: seededSetup.businessProfile.id, icpId: seededSetup.icp.id },
    headers: { ...HEADERS, 'idempotency-key': `e2e-controls-campaign-${run}` },
  });
  const campaign = await json<{ id: string }>(created, 201);
  await json(
    await api.patch(`${base}/campaigns/${campaign.id}`, {
      data: { mailboxes: [{ inboxConnectionId: mailbox.id, weight: 1 }] },
      headers: { ...HEADERS, 'if-match': created.headers().etag! },
    }),
    200,
  );
  await json(
    await api.post(`${base}/campaigns/${campaign.id}/enrollments`, {
      data: { source: { kind: 'contacts', contactIds: [contact.id] } },
      headers: { ...HEADERS, 'idempotency-key': `e2e-controls-enroll-${run}` },
    }),
    200,
  );

  // The fake Copywriter writes the first email; the Owner approves it.
  await json(
    await api.post(`${base}/campaigns/${campaign.id}/drafts/generate`, {
      data: {},
      headers: { ...HEADERS, 'idempotency-key': `e2e-controls-drafts-${run}` },
    }),
    202,
  );
  const drafts = await until(
    async () =>
      json<{ data: Array<{ id: string; status: string }> }>(
        await api.get(`${base}/campaigns/${campaign.id}/drafts?limit=50`, { headers: HEADERS }),
        200,
      ),
    (p) => p.data.some((d) => d.status === 'NEEDS_REVIEW'),
    'the draft to be written',
  );
  await json(
    await api.post(`${base}/drafts/bulk-approve`, {
      data: { ids: drafts.data.map((d) => d.id) },
      headers: HEADERS,
    }),
    200,
  );

  const setup = await api.get(`${base}/campaigns/${campaign.id}/setup`, { headers: HEADERS });
  expect(setup.ok(), await setup.text()).toBe(true);
  const launched = await json<{ campaign: { status: string } }>(
    await api.post(`${base}/campaigns/${campaign.id}/launch`, {
      headers: {
        ...HEADERS,
        'if-match': setup.headers().etag!,
        'idempotency-key': `e2e-controls-launch-${run}`,
      },
    }),
    200,
  );
  expect(launched.campaign.status).toBe('ACTIVE');
  return { base, campaignId: campaign.id, name, lead };
}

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
