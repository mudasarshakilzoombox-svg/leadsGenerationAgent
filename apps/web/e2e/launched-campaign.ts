// A campaign that really sends in fake mode, built through the API: the Owner's own healthy mailbox,
// one verified lead, the fake Copywriter's draft approved, launched. Worker running.
import type { APIRequestContext, Page } from '@playwright/test';
import { BASE_URL, expect, SEED } from './fixtures';

export const HEADERS = { origin: new URL(BASE_URL).origin, 'x-requested-with': 'lga-web' };

export async function json<T>(res: Awaited<ReturnType<APIRequestContext['get']>>, status: number) {
  expect(res.status(), await res.text()).toBe(status);
  return (await res.json()) as T;
}

export async function until<T>(
  read: () => Promise<T>,
  done: (v: T) => boolean,
  what: string,
  timeoutMs = 60_000,
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await read();
    if (done(v)) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** A Draft campaign of the Owner's with one verified lead and a healthy mailbox, made through the API. */
export async function enrolledCampaign(
  page: Page,
  run: string,
  settings: { sendWindow?: { days: number[]; start: string; end: string } } = {},
) {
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
      data: { ...settings, mailboxes: [{ inboxConnectionId: mailbox.id, weight: 1 }] },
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

  return { base, campaignId: campaign.id, mailboxId: mailbox.id, name, lead };
}

/** An Active one-lead campaign of the Owner's, launched through the API. */
export async function launchedCampaign(
  page: Page,
  run: string,
  settings: Parameters<typeof enrolledCampaign>[2] = {},
) {
  const api = page.request;
  const made = await enrolledCampaign(page, run, settings);
  const { base, campaignId } = made;

  // The fake Copywriter writes the first email; the Owner approves it.
  await json(
    await api.post(`${base}/campaigns/${campaignId}/drafts/generate`, {
      data: {},
      headers: { ...HEADERS, 'idempotency-key': `e2e-controls-drafts-${run}` },
    }),
    202,
  );
  const drafts = await until(
    async () =>
      json<{ data: Array<{ id: string; status: string }> }>(
        await api.get(`${base}/campaigns/${campaignId}/drafts?limit=50`, { headers: HEADERS }),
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

  const setup = await api.get(`${base}/campaigns/${campaignId}/setup`, { headers: HEADERS });
  expect(setup.ok(), await setup.text()).toBe(true);
  const launched = await json<{ campaign: { status: string } }>(
    await api.post(`${base}/campaigns/${campaignId}/launch`, {
      headers: {
        ...HEADERS,
        'if-match': setup.headers().etag!,
        'idempotency-key': `e2e-controls-launch-${run}`,
      },
    }),
    200,
  );
  expect(launched.campaign.status).toBe('ACTIVE');
  return made;
}
