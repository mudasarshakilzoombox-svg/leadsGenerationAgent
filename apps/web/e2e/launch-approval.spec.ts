// Launch approval (PRD APR-01, APR-03, APR-04; P3.3, ADR-0017, ADR-0058): a Member prepares a
// campaign (API: one verified lead, a new mailbox of hers; the fake Copywriter writes the draft), approves
// the first email in the review queue with the keyboard, sees every launch check green and
// submits for approval; an Admin approves it on Launch requests and the campaign goes Active.
// Fake providers only (INTEGRATIONS_MODE=fake), worker running.
import type { APIRequestContext, Page } from '@playwright/test';
import {
  BASE_URL,
  expect,
  expectAccessible,
  expectNoHorizontalOverflow,
  OWNER_STATE,
  SEED,
  signIn,
  test,
} from './fixtures';

test.setTimeout(180_000);

const HEADERS = { origin: new URL(BASE_URL).origin, 'x-requested-with': 'lga-web' };
const MEMBER = 'mia.member@acme-growth.test';
const ADMIN = 'adam.admin@acme-growth.test';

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

/** The Member's setup through the API: a verified lead enrolled, her mailbox, drafts written. */
async function prepareCampaign(page: Page, run: string) {
  const api = page.request;
  const { data } = await json<{ data: Array<{ workspace: { id: string; slug: string } }> }>(
    await api.get('/api/v1/workspaces', { headers: HEADERS }),
    200,
  );
  const ws = data.find((m) => m.workspace.slug === SEED.workspace)!.workspace.id;
  const base = `/api/v1/workspaces/${ws}`;

  // The seeded Brightdesk campaign gives the business and its active ICP.
  const campaigns = await json<{ data: Array<{ id: string; name: string }> }>(
    await api.get(`${base}/campaigns?limit=100`, { headers: HEADERS }),
    200,
  );
  const seeded = campaigns.data.find((c) => c.name.startsWith('Brightdesk'))!;
  const seededSetup = await json<{ businessProfile: { id: string }; icp: { id: string } }>(
    await api.get(`${base}/campaigns/${seeded.id}/setup`, { headers: HEADERS }),
    200,
  );
  // Her own mailbox on a domain whose SPF, DKIM and DMARC pass in the fake DNS (the seeded
  // domain is re-checked by the worker and has no records there).
  const connected = await api.post(`${base}/mailboxes`, {
    data: {
      preset: 'gmail',
      emailAddress: `mia.${run}@healthy-${run}.test`,
      smtp: { host: 'smtp.gmail.com', port: 465, security: 'TLS' },
      imap: { host: 'imap.gmail.com', port: 993, security: 'TLS' },
      username: `mia.${run}@healthy-${run}.test`,
      password: `fake_ok_${run}`,
    },
    headers: HEADERS,
  });
  expect(connected.ok(), await connected.text()).toBe(true);
  const mailbox = (await connected.json()) as {
    id: string;
    status: string;
    sendingDomainId: string | null;
  };
  expect(mailbox.status).toBe('CONNECTED');
  const dns = await api.post(`${base}/sending-domains/${mailbox.sendingDomainId}/check`, {
    headers: HEADERS,
  });
  expect(dns.ok(), await dns.text()).toBe(true);

  // A new lead at a business domain; auto-verify (fake verifier) marks the email valid.
  const contact = await json<{ id: string }>(
    await api.post(`${base}/contacts`, {
      data: {
        firstName: 'Priya',
        lastName: `Launch ${run}`,
        email: `valid.priya.${run}@launch-${run}.example`, // "valid…" = a valid result in the fake verifier
        title: 'Head of Support',
        companyName: `Launchco ${run}`,
        country: 'GB',
        lawfulBasis: 'LEGITIMATE_INTEREST',
        icpId: seededSetup.icp.id,
      },
      headers: { ...HEADERS, 'idempotency-key': `e2e-launch-contact-${run}` },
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

  const name = `E2E launch ${run}`;
  const created = await api.post(`${base}/campaigns`, {
    data: { name, businessProfileId: seededSetup.businessProfile.id, icpId: seededSetup.icp.id },
    headers: { ...HEADERS, 'idempotency-key': `e2e-launch-campaign-${run}` },
  });
  const campaign = await json<{ id: string }>(created, 201);
  const patched = await api.patch(`${base}/campaigns/${campaign.id}`, {
    data: { mailboxes: [{ inboxConnectionId: mailbox.id, weight: 1 }] },
    headers: { ...HEADERS, 'if-match': created.headers().etag! },
  });
  await json(patched, 200);
  const enrolled = await json<{ enrolled: number }>(
    await api.post(`${base}/campaigns/${campaign.id}/enrollments`, {
      data: { source: { kind: 'contacts', contactIds: [contact.id] } },
      headers: { ...HEADERS, 'idempotency-key': `e2e-launch-enroll-${run}` },
    }),
    200,
  );
  expect(enrolled.enrolled).toBe(1);
  return { ws, base, campaignId: campaign.id, name };
}

test('a Member submits a campaign for approval and an Admin approves it', async ({
  browser,
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop-chrome', 'runs once; it launches a campaign');
  const run = Date.now().toString(36);
  await signIn(page, MEMBER);
  const { base, campaignId, name } = await prepareCampaign(page, run);

  // Review step: write the first email (1 credit, confirmed), then review it.
  await page.goto(`/${SEED.workspace}/campaigns/${campaignId}/edit?step=review`);
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  await page.getByRole('button', { name: /Generate drafts/ }).click();
  const confirm = page.getByRole('dialog');
  await expect(confirm.getByText(/1 first email for 1 credit/)).toBeVisible();
  await confirm.getByRole('button', { name: /Generate for 1 credit/ }).click();
  await expect(page.getByRole('link', { name: /Review drafts \(1\)/ })).toBeVisible({
    timeout: 60_000,
  });
  await page.getByRole('link', { name: /Review drafts/ }).click();

  // Review queue: the draft and its facts panel; A approves it.
  await expect(page.getByRole('heading', { level: 1, name: 'Review drafts' })).toBeVisible();
  const draft = page.getByRole('article', { name: 'Draft' });
  await expect(draft.getByRole('heading', { name: `Priya Launch ${run}` })).toBeVisible();
  await expect(draft.getByLabel('Facts used')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectAccessible(page);
  await page.keyboard.press('a');
  await expect(page.getByText('All caught up. No drafts waiting.')).toBeVisible();
  await expect(page.getByText(/All step 1 drafts approved/)).toBeVisible();

  // Launch checks all green; a Member with approval ON only gets Submit for approval.
  await page.getByRole('link', { name: 'Go to launch' }).click();
  const checks = page.getByRole('list', { name: 'Launch checks' });
  await expect(checks).toBeVisible();
  await expect(checks.getByText(/: failed$/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Launch', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Submit for approval' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Submit' }).click();
  await expect(page.getByText('Waiting for approval')).toBeVisible();
  await expectAccessible(page);

  // The Admin approves on Launch requests (a separate session).
  const adminContext = await browser.newContext();
  const admin = await adminContext.newPage();
  await signIn(admin, ADMIN);
  await admin.goto(`/${SEED.workspace}/campaigns/approvals`);
  await expect(admin.getByRole('heading', { level: 1, name: 'Launch requests' })).toBeVisible();
  const card = admin.getByRole('main').getByRole('listitem').filter({ hasText: name });
  await expect(card).toContainText('Requested by Mia Member');
  await expectAccessible(admin);
  await card.getByRole('button', { name: 'Approve and launch' }).click();
  await admin.getByRole('dialog').getByRole('button', { name: 'Approve and launch' }).click();
  // The dialog closes once the approval is done (the page behind it is hidden until then).
  await expect(admin.getByRole('dialog')).toBeHidden({ timeout: 30_000 });
  await expect(card).toHaveCount(0);

  const after = await json<{ status: string; approvedAt: string | null }>(
    await admin.request.get(`${base}/campaigns/${campaignId}/setup`, { headers: HEADERS }),
    200,
  );
  expect(after.status).toBe('ACTIVE');
  expect(after.approvedAt).not.toBeNull();
  await adminContext.close();
});

test.describe('as the Owner', () => {
  test.use({ storageState: OWNER_STATE });

  test('the Launch requests page works on every viewport', async ({ page }) => {
    await page.goto(`/${SEED.workspace}/campaigns/approvals`);
    await expect(page.getByRole('heading', { level: 1, name: 'Launch requests' })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await expectAccessible(page);
    // The seeded Brightdesk launch was approved by the Admin.
    await page.getByRole('button', { name: 'Approved' }).click();
    await expect(
      page.getByRole('main').getByText('Brightdesk - Heads of Support').first(),
    ).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });
});
