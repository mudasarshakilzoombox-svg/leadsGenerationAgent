// @vitest-environment jsdom
// Campaign controls (PRD SND-07, SA-02/SA-03 banner; ADR-0062): Pause with a confirmation and
// If-Match, Resume with the refused checks shown, the bounce pause kept for Owners and Admins,
// Members limited to their own campaigns, Stop and Remove on leads, and the standing banner.
import type {
  CampaignDetail,
  CampaignEnrollmentItem,
  LaunchCheck,
  MembershipSummary,
} from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SendingStandingBanner } from '@/components/shell/sending-standing-banner';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { CampaignLeads, leadReason, PausedBanner, PauseResumeAction } from './campaign-controls';

vi.setConfig({ testTimeout: 30_000 });

const refresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh }),
  usePathname: () => '/acme/campaigns/c',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  refresh.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const WS = '00000000-0000-7000-8000-000000000001';
const CAMPAIGN = '00000000-0000-7000-8000-0000000000c1';
const USER = '00000000-0000-7000-8000-0000000000e1';
const OTHER = '00000000-0000-7000-8000-0000000000e2';
const E1 = '00000000-0000-7000-8000-0000000000d1';
const E2 = '00000000-0000-7000-8000-0000000000d2';

const campaign = (over: Partial<CampaignDetail> = {}): CampaignDetail => ({
  id: CAMPAIGN,
  name: 'Spring outreach',
  status: 'ACTIVE',
  autonomyLevel: 'L1',
  businessProfileName: 'Acme',
  icpName: 'Founders',
  recipients: 2,
  sent: 1,
  replies: 0,
  meetings: 0,
  pausedReason: null,
  rowVersion: 7,
  createdByUserId: USER,
  launchedAt: '2026-12-01T00:00:00.000Z',
  createdAt: '2026-12-01T00:00:00.000Z',
  steps: [],
  recipientStatus: { ACTIVE: 2 },
  approval: null,
  mailboxes: [],
  ...over,
});

const lead = (id: string, over: Partial<CampaignEnrollmentItem> = {}): CampaignEnrollmentItem => ({
  id,
  status: 'ACTIVE',
  enrolledAt: '2026-12-01T00:00:00.000Z',
  contact: {
    id: `${id.slice(0, -2)}99`,
    fullName: id === E1 ? 'Ada Lovelace' : 'Grace Hopper',
    email: null,
    title: null,
    companyName: 'Analytical',
  },
  lead: { id: `${id.slice(0, -2)}88`, tier: 'A', score: 90 },
  mailbox: null,
  stepsSent: 0,
  lastSentAt: null,
  stopReason: null,
  lastBlockReason: null,
  ...over,
});

const EDIT = ['campaigns.edit'];
const ADMIN = ['campaigns.edit', 'campaigns.approve_launch'];

function withWorkspace(
  ui: ReactNode,
  permissions: string[],
  roleKey = 'OWNER',
  workspace: Partial<MembershipSummary['workspace']> = {},
) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: roleKey as MembershipSummary['roleKey'],
    permissions,
    workspace: {
      id: WS,
      name: 'Acme',
      slug: 'acme',
      status: 'ACTIVE',
      planKey: 'starter',
      ...workspace,
    },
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
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  });

const posts = () =>
  fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');

/** Pause/Resume plus the banner, sharing the refused checks like the campaign page. */
function Controls({ c }: { c: CampaignDetail }) {
  const [refused, setRefused] = useState<LaunchCheck[] | null>(null);
  return (
    <>
      <PauseResumeAction campaign={c} onRefused={setRefused} />
      <PausedBanner campaign={c} refused={refused} />
    </>
  );
}

describe('Pause and Resume (SND-07)', () => {
  it('Pause asks for confirmation and sends If-Match with the row version', async () => {
    fetchMock.mockImplementation(async () => json(200, { campaign: {} }));
    withWorkspace(<Controls c={campaign()} />, EDIT);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    const dialog = await screen.findByRole('dialog');
    expect(posts()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pause campaign' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const [url, init] = posts()[0]!;
    expect(String(url)).toContain(`/campaigns/${CAMPAIGN}/pause`);
    expect(new Headers(init?.headers).get('if-match')).toBe('W/"7"');
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it('shows why a campaign is paused, and a refused resume shows the failed checks', async () => {
    fetchMock.mockImplementation(async () =>
      json(422, {
        type: 'about:blank',
        title: 'Checks failed',
        status: 422,
        code: 'LAUNCH_CHECKS_FAILED',
        checks: [
          {
            id: 'HEALTHY_MAILBOX',
            status: 'FAIL',
            blocking: true,
            detail: 'No healthy mailbox',
            fix: null,
          },
        ],
      }),
    );
    withWorkspace(<Controls c={campaign({ status: 'PAUSED', pausedReason: 'MANUAL' })} />, EDIT);
    expect(screen.getByText('Paused by a teammate')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(await screen.findByText('Fix these to resume')).toBeTruthy();
    expect(screen.getByText('No healthy mailbox')).toBeTruthy();
  });

  it('reloads the page on a stale version (412)', async () => {
    fetchMock.mockImplementation(async () =>
      json(412, { type: 'about:blank', title: 'Stale', status: 412, code: 'PRECONDITION_FAILED' }),
    );
    withWorkspace(<Controls c={campaign({ status: 'PAUSED', pausedReason: 'MANUAL' })} />, EDIT);
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it('keeps a bounce pause for Owners and Admins', () => {
    const c = campaign({ status: 'PAUSED', pausedReason: 'BOUNCE_THRESHOLD' });
    withWorkspace(<Controls c={c} />, EDIT, 'MEMBER');
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(screen.getByText('Paused: too many bounces')).toBeTruthy();
    cleanup();
    withWorkspace(<Controls c={c} />, ADMIN, 'ADMIN');
    expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
  });

  it("hides the controls on another member's campaign and for Read-only", () => {
    withWorkspace(<Controls c={campaign({ createdByUserId: OTHER })} />, EDIT, 'MEMBER');
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
    cleanup();
    withWorkspace(<Controls c={campaign()} />, [], 'READ_ONLY');
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
  });
});

describe('Campaign leads (SND-07)', () => {
  function routes() {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('/enrollments?'))
        return json(200, {
          data: [
            lead(E1, { stepsSent: 1, lastSentAt: '2026-12-02T09:00:00.000Z' }),
            lead(E2, { lastBlockReason: 'SP-10:MAILBOX_CAPACITY' }),
          ],
          nextCursor: null,
        });
      if (url.endsWith('/enrollments/stop') && init?.method === 'POST')
        return json(200, { updated: 2, skipped: 0 });
      if (url.endsWith('/enrollments/remove') && init?.method === 'POST')
        return json(200, { removed: 1 });
      return json(404, { type: 'about:blank', title: 'Not found', status: 404, code: 'NOT_FOUND' });
    });
  }

  it('lists leads with their hold reason and stops the selected ones after a confirmation', async () => {
    routes();
    withWorkspace(<CampaignLeads campaign={campaign()} />, EDIT);
    expect((await screen.findAllByText('Held: Mailbox at capacity')).length).toBeGreaterThan(0);
    const selectAll = screen.getAllByRole('checkbox', { name: /select all/i })[0]!;
    fireEvent.click(selectAll);
    fireEvent.click(await screen.findByRole('button', { name: /Stop \(2\)/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop leads' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const [url, init] = posts()[0]!;
    expect(String(url)).toContain('/enrollments/stop');
    expect(JSON.parse(String(init?.body))).toEqual({ enrollmentIds: [E1, E2] });
  });

  it('removes only leads no email has gone to', async () => {
    routes();
    withWorkspace(<CampaignLeads campaign={campaign()} />, EDIT);
    await screen.findAllByText('Held: Mailbox at capacity');
    fireEvent.click(screen.getAllByRole('checkbox', { name: /select all/i })[0]!);
    fireEvent.click(await screen.findByRole('button', { name: /Remove \(1\)/ }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(String(posts()[0]![1]?.body))).toEqual({ enrollmentIds: [E2] });
  });

  it('describes why a lead ended', () => {
    expect(
      leadReason({ status: 'STOPPED', stopReason: 'manual_stop', lastBlockReason: null }),
    ).toBe('Manual stop');
    expect(
      leadReason({
        status: 'ACTIVE',
        stopReason: null,
        lastBlockReason: 'SP-02:KILL_SWITCH:GLOBAL',
      }),
    ).toBe('Held: Sending stopped by the platform');
    expect(leadReason({ status: 'ACTIVE', stopReason: null, lastBlockReason: null })).toBeNull();
  });
});

describe('SendingStandingBanner (SA-02, SA-03)', () => {
  it('shows nothing in good standing', () => {
    withWorkspace(<SendingStandingBanner />, [], 'OWNER', { sendingStanding: 'GOOD' });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('explains a restriction with its reason', () => {
    withWorkspace(<SendingStandingBanner />, [], 'MEMBER', {
      sendingStanding: 'RESTRICTED',
      standingReason: 'High bounce rate',
    });
    const banner = screen.getByRole('status');
    expect(banner.textContent).toContain('Your sending is restricted.');
    expect(banner.textContent).toContain('half its daily limit');
    expect(banner.textContent).toContain('High bounce rate');
  });

  it('shows a platform sending stop', () => {
    withWorkspace(<SendingStandingBanner />, [], 'OWNER', { sendingPaused: true });
    expect(screen.getByRole('status').textContent).toContain('Sending is paused by the platform.');
  });
});
