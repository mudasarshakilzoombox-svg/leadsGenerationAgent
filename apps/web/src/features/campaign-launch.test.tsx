// @vitest-environment jsdom
// Launch preparation and launch approval in the web (PRD CAM-04, APR-03, APR-04; ADR-0058):
// Generate drafts with its cost, the launch checklist with fix links, Launch vs Submit for
// approval by permission, the 422 checks shown, the rejection comment, and the Launch requests
// page (approve, reject with a comment, no self-approval).
import type { CampaignSetup, DraftSummary, LaunchCheck, MembershipSummary } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { ApprovalBanner, LaunchPanel } from './campaign-launch';
import { LaunchApprovalsView } from './launch-approvals';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/campaigns/c/edit',
  useSearchParams: () => new URLSearchParams('step=review'),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const WS = '00000000-0000-7000-8000-000000000001';
const CAMPAIGN = '00000000-0000-7000-8000-0000000000c1';
const USER = '00000000-0000-7000-8000-0000000000e1';
const OTHER = '00000000-0000-7000-8000-0000000000e2';
const APPROVAL = '00000000-0000-7000-8000-0000000000f1';
const STEP = '00000000-0000-7000-8000-000000000051';

const setup = (over: Partial<CampaignSetup> = {}): CampaignSetup => ({
  id: CAMPAIGN,
  name: 'Spring outreach',
  status: 'DRAFT',
  businessProfile: { id: '00000000-0000-7000-8000-0000000000b1', name: 'Acme' },
  icp: { id: '00000000-0000-7000-8000-0000000000a1', name: 'Founders', status: 'ACTIVE' },
  offering: null,
  autonomyLevel: 'L1',
  allowedAutonomy: ['L0', 'L1'],
  timezoneMode: 'RECIPIENT',
  timezone: null,
  workspaceTimezone: 'UTC',
  sendWindow: { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' },
  startAt: null,
  dailyCap: null,
  allowCatchAll: false,
  steps: [],
  mailboxes: [],
  dailyCapacity: 10,
  enrollments: { total: 12, byStatus: { PENDING: 12 } },
  editable: { settings: true, basics: true, config: true, addLeads: true, removeLeads: true },
  approval: null,
  generationPaused: null,
  launchedAt: null,
  approvedAt: null,
  createdByUserId: USER,
  rowVersion: 3,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...over,
});

const summary = (over: Partial<DraftSummary> = {}): DraftSummary => ({
  total: 0,
  byStatus: {},
  steps: [{ stepId: STEP, stepOrder: 1, intent: 'INTRO', byStatus: {} }],
  blocking: 0,
  withWarnings: 0,
  toGenerate: 12,
  creditsPerDraft: 1,
  creditsAvailable: 150,
  firstDayVolume: 10,
  step1Approved: 0,
  generationPaused: null,
  ...over,
});

const check = (
  id: LaunchCheck['id'],
  status: LaunchCheck['status'],
  fix: LaunchCheck['fix'] = null,
) => ({
  id,
  status,
  blocking: true,
  detail: status === 'PASS' ? null : `${id} detail`,
  fix,
});

function withWorkspace(ui: ReactNode, permissions: string[], roleKey = 'OWNER') {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: roleKey as MembershipSummary['roleKey'],
    permissions,
    workspace: { id: WS, name: 'Acme', slug: 'acme', status: 'TRIALING', planKey: 'trial' },
  };
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TooltipProvider>
        <WorkspaceProvider
          user={{
            id: USER,
            email: 'owner@acme.test',
            name: 'Olivia',
            emailVerified: true,
            isPlatformAdmin: false,
            locale: null,
            timezone: null,
            hasPassword: true,
          }}
          membership={m}
          memberships={[m]}
          projects={[]}
          project={null}
          unreadReplies={0}
        >
          {ui}
        </WorkspaceProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': status >= 400 ? 'application/problem+json' : 'application/json',
    },
  });

const host = (over: Partial<CampaignSetup> = {}) => ({
  setup: setup(over),
  flush: vi.fn(async () => undefined),
  version: { current: 3 },
  replace: vi.fn(),
  markStale: vi.fn(),
});

function routes(opts: { summary?: DraftSummary; checks?: LaunchCheck[]; launch?: () => Response }) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/drafts/summary')) return json(200, opts.summary ?? summary());
    if (url.endsWith('/launch-checks')) {
      const checks = opts.checks ?? [check('LEADS', 'PASS')];
      return json(200, {
        ready: checks.every((c) => c.status !== 'FAIL'),
        checks,
        checkedAt: '2026-12-07T00:00:00.000Z',
      });
    }
    if (url.endsWith('/drafts/generate') && method === 'POST')
      return json(202, { queued: 12, alreadyLive: 0, credits: 12 });
    if ((url.endsWith('/launch') || url.endsWith('/submit-for-approval')) && method === 'POST')
      return opts.launch?.() ?? json(200, { campaign: setup({ status: 'ACTIVE' }) });
    return json(404, { type: 'about:blank', title: 'Not found', status: 404, code: 'NOT_FOUND' });
  });
}

const posts = () =>
  fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');

describe('LaunchPanel (APR-03, APR-04)', () => {
  it('Generate drafts shows the cost and confirms before spending (CAM-04, BIL-03 AC3)', async () => {
    routes({});
    withWorkspace(<LaunchPanel host={host()} />, ['drafts.generate', 'campaigns.launch']);
    const button = await screen.findByRole('button', { name: /Generate drafts/ });
    expect(button.textContent).toContain('12 credits');
    fireEvent.click(button);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('12 first emails');
    expect(dialog.textContent).toContain('150 credits available');
    fireEvent.click(within(dialog).getByRole('button', { name: /Generate for 12 credits/ }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const [url, init] = posts()[0]!;
    expect(String(url)).toContain(`/campaigns/${CAMPAIGN}/drafts/generate`);
    expect(new Headers(init?.headers).get('idempotency-key')).toBeTruthy();
  });

  it('disables Generate drafts when the credits do not cover it', async () => {
    routes({ summary: summary({ creditsAvailable: 5 }) });
    withWorkspace(<LaunchPanel host={host()} />, ['drafts.generate']);
    const button = await screen.findByRole('button', { name: /Generate drafts/ });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/needs 12 credits; you have 5 credits/)).toBeTruthy();
  });

  it('shows failed checks with fix links and keeps Launch disabled (APR-03 AC2)', async () => {
    routes({
      checks: [
        check('PHYSICAL_ADDRESS', 'FAIL', 'workspace-settings'),
        check('CREDITS', 'FAIL', 'billing'),
        check('SENDERS', 'FAIL', 'campaign-senders'),
        check('LEADS', 'PASS'),
      ],
    });
    const onSelect = vi.fn();
    withWorkspace(<LaunchPanel host={host()} onSelect={onSelect} />, ['campaigns.launch']);
    const list = await screen.findByRole('list', { name: 'Launch checks' });
    const fixes = within(list).getAllByText('Fix');
    expect(fixes).toHaveLength(3);
    expect(fixes[0]!.closest('a')?.getAttribute('href')).toBe('/acme/settings');
    expect(fixes[1]!.closest('a')?.getAttribute('href')).toBe('/acme/billing');
    fireEvent.click(fixes[2]!);
    expect(onSelect).toHaveBeenCalledWith('senders');
    const launch = screen.getByRole('button', { name: 'Launch' }) as HTMLButtonElement;
    expect(launch.disabled).toBe(true);
  });

  it('launches with If-Match and an Idempotency-Key when every check passes', async () => {
    routes({});
    const h = host();
    withWorkspace(<LaunchPanel host={h} />, ['campaigns.launch']);
    const launch = await screen.findByRole('button', { name: 'Launch' });
    await waitFor(() => expect((launch as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(launch);
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Launch' }),
    );
    await waitFor(() => expect(h.replace).toHaveBeenCalled());
    const [url, init] = posts()[0]!;
    expect(String(url)).toContain(`/campaigns/${CAMPAIGN}/launch`);
    const headers = new Headers(init?.headers);
    expect(headers.get('if-match')).toBe('W/"3"');
    expect(headers.get('idempotency-key')).toBeTruthy();
    expect(h.flush).toHaveBeenCalled();
  });

  it('offers Submit for approval to a Member without campaigns.launch (APR-04)', async () => {
    routes({});
    withWorkspace(
      <LaunchPanel host={host()} />,
      ['campaigns.submit_for_approval', 'drafts.generate'],
      'MEMBER',
    );
    const submit = await screen.findByRole('button', { name: 'Submit for approval' });
    expect(screen.queryByRole('button', { name: 'Launch' })).toBeNull();
    await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(submit);
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Submit' }),
    );
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(String(posts()[0]![0])).toContain('/submit-for-approval');
  });

  it('shows the checks a 422 LAUNCH_CHECKS_FAILED returned', async () => {
    routes({
      launch: () =>
        json(422, {
          type: 'about:blank',
          title: 'Launch checks failed',
          status: 422,
          code: 'UNPROCESSABLE',
          detail: 'Fix the failed launch checks first.',
          reason: 'LAUNCH_CHECKS_FAILED',
          checks: [check('HEALTHY_MAILBOX', 'FAIL', 'channels')],
        }),
    });
    withWorkspace(<LaunchPanel host={host()} />, ['campaigns.launch']);
    const launch = await screen.findByRole('button', { name: 'Launch' });
    await waitFor(() => expect((launch as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(launch);
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Launch' }),
    );
    expect(await screen.findByText('HEALTHY_MAILBOX detail')).toBeTruthy();
    expect(screen.getByText('Fix').closest('a')?.getAttribute('href')).toBe('/acme/integrations');
  });

  it('shows the out-of-credits pause with a Buy credits link (CAM-04 AC4)', async () => {
    routes({});
    withWorkspace(
      <LaunchPanel
        host={host({
          generationPaused: { reason: 'OUT_OF_CREDITS', since: '2026-12-07T10:00:00.000Z' },
        })}
      />,
      ['campaigns.launch'],
    );
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Paused: out of credits');
    expect(within(alert).getByRole('link', { name: 'Buy credits' }).getAttribute('href')).toBe(
      '/acme/billing',
    );
  });
});

describe('ApprovalBanner (APR-04 AC3)', () => {
  const approval = {
    id: APPROVAL,
    comment: 'Drop the tier C leads.',
    requestedBy: { id: USER, name: 'Mia' },
    decidedBy: { id: OTHER, name: 'Adam' },
    createdAt: '2026-12-07T09:00:00.000Z',
    decidedAt: '2026-12-07T10:00:00.000Z',
  };

  it('shows the rejection comment on a Draft', () => {
    withWorkspace(
      <ApprovalBanner setup={setup({ approval: { ...approval, status: 'REJECTED' } })} />,
      [],
    );
    expect(screen.getByText(/Launch rejected by Adam/)).toBeTruthy();
    expect(screen.getByText('Drop the tier C leads.')).toBeTruthy();
  });

  it('shows the waiting state while approval is pending', () => {
    withWorkspace(
      <ApprovalBanner
        setup={setup({
          status: 'PENDING_APPROVAL',
          approval: {
            ...approval,
            status: 'PENDING',
            comment: null,
            decidedBy: null,
            decidedAt: null,
          },
        })}
      />,
      [],
    );
    expect(screen.getByText('Waiting for approval')).toBeTruthy();
  });
});

describe('Launch requests (APR-04)', () => {
  const item = (requestedBy: string) => ({
    id: APPROVAL,
    status: 'PENDING',
    comment: null,
    campaign: {
      id: CAMPAIGN,
      name: 'Spring outreach',
      status: 'PENDING_APPROVAL',
      businessProfileName: 'Acme',
      enrolled: 12,
      steps: 3,
      senders: 1,
      startAt: null,
    },
    requestedBy: { id: requestedBy, name: 'Mia' },
    decidedBy: null,
    checks: [check('LEADS', 'PASS')],
    createdAt: '2026-12-07T09:00:00.000Z',
    decidedAt: null,
  });

  function approvals(requestedBy: string) {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/campaign-approvals?')) {
        return json(200, { data: [item(requestedBy)], nextCursor: null });
      }
      if (init?.method === 'POST') return json(200, { campaign: setup({ status: 'ACTIVE' }) });
      return json(404, { type: 'about:blank', title: 'Not found', status: 404 });
    });
  }

  it('an Admin approves another member’s request', async () => {
    approvals(OTHER);
    withWorkspace(<LaunchApprovalsView />, ['campaigns.approve_launch'], 'ADMIN');
    fireEvent.click(await screen.findByRole('button', { name: /Approve and launch/ }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Approve and launch' }),
    );
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(String(posts()[0]![0])).toContain(`/campaign-approvals/${APPROVAL}/approve`);
  });

  it('rejecting needs a comment', async () => {
    approvals(OTHER);
    withWorkspace(<LaunchApprovalsView />, ['campaigns.approve_launch'], 'ADMIN');
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reject' }));
    expect(await within(dialog).findByText('Say what needs to change.')).toBeTruthy();
    expect(posts()).toHaveLength(0);
    fireEvent.change(within(dialog).getByLabelText('Comment'), {
      target: { value: 'Tighten step 1.' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const [url, init] = posts()[0]!;
    expect(String(url)).toContain('/reject');
    expect(JSON.parse(String(init?.body))).toEqual({ comment: 'Tighten step 1.' });
  });

  it('does not offer approval of your own request (TM-02)', async () => {
    approvals(USER);
    withWorkspace(<LaunchApprovalsView />, ['campaigns.approve_launch'], 'ADMIN');
    expect(await screen.findByText(/another Owner or Admin approves it/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Approve and launch/ })).toBeNull();
  });

  it('shows requests read-only without campaigns.approve_launch', async () => {
    approvals(OTHER);
    withWorkspace(<LaunchApprovalsView />, [], 'MEMBER');
    expect(await screen.findByText('Spring outreach')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Approve and launch/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
  });
});
