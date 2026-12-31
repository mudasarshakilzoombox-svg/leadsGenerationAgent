// @vitest-environment jsdom
// Reports (PRD ANA-01 to ANA-04, ANA-08; ADR-0068): days, links that keep the range, the real
// bounce limit, "no data" next to zero, and exports with the password step.
import type {
  Analytics,
  CampaignFigures,
  CampaignReport,
  Deliverability,
  MembershipSummary,
  Usage,
  UserSummary,
} from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDay } from '@/lib/format';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { CampaignReportView } from './campaign-report';
import { DeliverabilityView } from './deliverability';
import { AnalyticsView } from './overview';
import { UsageView } from './usage';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/analytics',
  useSearchParams: () => new URLSearchParams(),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  toast.success.mockReset();
  toast.error.mockReset();
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const id = (n: number) => `00000000-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`;
const dates = {
  range: '7d' as const,
  from: '2026-12-24',
  to: '2026-12-30',
  timezone: 'America/New_York',
};
const none: CampaignFigures = {
  sent: 0,
  hardBounced: 0,
  contacted: 0,
  replies: 0,
  positive: 0,
  unsubscribed: 0,
  meetings: 0,
  replyRate: null,
  positiveReplyRate: null,
  hardBounceRate: null,
  unsubscribeRate: null,
};
const some: CampaignFigures = { ...none, sent: 40, contacted: 40, replies: 0, replyRate: 0 };

const analytics: Analytics = {
  ...dates,
  kpis: [],
  series: [{ date: '2026-12-30', sent: 40, replies: 0 }],
  campaigns: [{ id: id(1), name: 'Spring', status: 'ACTIVE', ...some }],
  mailboxes: [],
  credits: { usedByAction: [], remaining: 10 },
};

function show(ui: ReactElement, permissions: string[] = ['contacts.export']) {
  const membership = {
    workspace: {
      id: id(99),
      name: 'Acme',
      slug: 'acme',
      timezone: dates.timezone,
      status: 'ACTIVE',
    },
    role: 'OWNER',
    permissions,
  } as unknown as MembershipSummary;
  return render(
    <TooltipProvider>
      <WorkspaceProvider
        user={{} as UserSummary}
        membership={membership}
        memberships={[membership]}
        projects={[]}
        project={null}
        unreadReplies={0}
      >
        {ui}
      </WorkspaceProvider>
    </TooltipProvider>,
  );
}

const csv = () =>
  new Response('x', {
    status: 200,
    headers: {
      'x-export-count': '1',
      'content-disposition': 'attachment; filename="leads-2026-12-30.csv"',
    },
  });
const problem = (code: string) =>
  new Response(JSON.stringify({ type: 'x', title: 'x', status: 403, code, detail: 'x' }), {
    status: 403,
    headers: { 'content-type': 'application/problem+json' },
  });

async function choose(label: string) {
  const trigger = screen.getByRole('button', { name: 'Export CSV' });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: label }));
}

describe('formatDay', () => {
  it('shows the calendar day in every time zone', () => {
    expect(formatDay('2026-12-30')).toBe('Dec 30, 2026');
  });
});

describe('Analytics overview', () => {
  it('links campaigns to their report and tabs to the same range', () => {
    show(<AnalyticsView data={analytics} />);
    expect(screen.getByText(/Dec 24, 2026 – Dec 30, 2026/)).toBeTruthy();
    const links = screen.getAllByRole('link', { name: /Spring/ });
    expect(links[0]!.getAttribute('href')).toBe(`/acme/analytics/campaigns/${id(1)}?range=7d`);
    const tabs = within(screen.getByRole('navigation', { name: 'Reports' }));
    expect(tabs.getByRole('link', { name: 'Usage' }).getAttribute('href')).toBe(
      '/acme/analytics/usage?range=7d',
    );
    expect(tabs.getByRole('link', { name: 'Overview' }).getAttribute('aria-current')).toBe('page');
  });

  it('names the real bounce limit', () => {
    show(<AnalyticsView data={analytics} />);
    expect(screen.getByText(/more than 5%/)).toBeTruthy();
  });

  it('says when only the newest campaigns are listed', () => {
    const campaigns = Array.from({ length: 100 }, (_, i) => ({
      ...analytics.campaigns[0]!,
      id: `${id(1).slice(0, -3)}${String(i).padStart(3, '0')}`,
    }));
    show(<AnalyticsView data={{ ...analytics, campaigns }} />);
    expect(screen.getByText(/The 100 newest campaigns are listed/)).toBeTruthy();
  });
});

describe('exports', () => {
  it('are hidden without the permission', () => {
    show(<AnalyticsView data={analytics} />, []);
    expect(screen.queryByRole('button', { name: 'Export CSV' })).toBeNull();
  });

  it('send the range with campaign results and nothing with leads', async () => {
    fetchMock.mockImplementation(async () => csv());
    show(<AnalyticsView data={analytics} />);
    await choose('Campaign results (this range)');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Exported 1 row.'));
    await choose('All leads');
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Exported 1 lead.'));
    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.body])).toEqual([
      [`/api/v1/workspaces/${id(99)}/exports/campaign-results`, '{"range":"7d"}'],
      [`/api/v1/workspaces/${id(99)}/exports/leads`, '{}'],
    ]);
  });

  it('ask for the password, then go on with the same file', async () => {
    fetchMock.mockResolvedValueOnce(problem('REAUTH_REQUIRED'));
    show(<AnalyticsView data={analytics} />);
    await choose('All meetings');
    const dialog = await screen.findByRole('dialog', { name: 'Confirm your password' });
    fetchMock.mockImplementation(async (url) =>
      String(url).includes('exports') ? csv() : new Response(null, { status: 204 }),
    );
    fireEvent.change(within(dialog).getByLabelText('Password'), { target: { value: 'secret' } });
    fireEvent.submit(dialog.querySelector('form')!);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Exported 1 meeting.'));
    expect(String(fetchMock.mock.calls.at(-1)![0])).toContain('/exports/meetings');
  });

  it('show why an export was refused', async () => {
    fetchMock.mockResolvedValue(problem('FORBIDDEN'));
    show(<AnalyticsView data={analytics} />);
    await choose('All leads');
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('campaign report', () => {
  it('keeps "no data" apart from zero', () => {
    const data: CampaignReport = {
      ...dates,
      campaign: { id: id(1), name: 'Spring', status: 'ACTIVE' },
      kpis: [],
      series: [{ date: '2026-12-30', sent: 0, replies: 0 }],
      steps: [
        { id: id(2), stepOrder: 1, intent: 'INTRO', ...some },
        { id: id(3), stepOrder: 2, intent: 'FOLLOW_UP', ...none },
      ],
      mailboxes: [],
    };
    show(<CampaignReportView data={data} />);
    const rows = within(screen.getByRole('table', { name: 'Results by step' })).getAllByRole('row');
    expect(rows[1]!.textContent).toMatch(/1\. Intro.*0%/);
    expect(rows[2]!.textContent).toMatch(/2\. Follow up.*—/);
    expect(screen.getByText('No mailbox is assigned to this campaign.')).toBeTruthy();
    expect(screen.getByText('No activity in this range')).toBeTruthy();
  });
});

describe('deliverability', () => {
  const data: Deliverability = {
    ...dates,
    series: [{ date: '2026-12-30', sent: 0, hardBounced: 0 }],
    mailboxes: [],
    domains: [],
    pauses: [],
  };

  it('offers to connect a mailbox when there is none', () => {
    show(<DeliverabilityView data={data} />);
    expect(screen.getByRole('link', { name: 'Open channels' }).getAttribute('href')).toBe(
      '/acme/integrations',
    );
  });

  it('explains why a mailbox stopped', () => {
    show(
      <DeliverabilityView
        data={{
          ...data,
          mailboxes: [
            {
              id: id(4),
              emailAddress: 'a@acme.example',
              status: 'PAUSED',
              statusReason: 'BOUNCE_RATE',
              dailyLimit: 30,
              sent: 40,
              hardBounced: 4,
              softBounced: 0,
              rejected: 0,
              failed: 0,
              hardBounceRate: 0.1,
              series: data.series,
            },
          ],
          pauses: [
            {
              id: id(5),
              at: '2026-12-29T10:00:00.000Z',
              mailboxId: id(4),
              emailAddress: 'a@acme.example',
              status: 'PAUSED',
              reason: 'BOUNCE_RATE',
              automatic: true,
            },
          ],
        }}
      />,
    );
    expect(screen.getByText(/More than 5% of emails bounced/)).toBeTruthy();
    expect(screen.getByText(/· automatic/)).toBeTruthy();
  });
});

describe('usage', () => {
  it('shows credits by type and the plan limits', () => {
    const data: Usage = {
      ...dates,
      credits: {
        used: 12.5,
        remaining: 100,
        byAction: [{ action: 'verification', credits: 12.5 }],
        series: [{ date: '2026-12-30', value: 12.5 }],
      },
      limits: {
        emails: { used: 40, limit: null, period: '2026-12' },
        mailboxes: { used: 1, limit: 2 },
        seats: { used: 1, limit: 2 },
      },
    };
    show(<UsageView data={data} />);
    expect(
      within(screen.getByRole('list', { name: 'Credits by type' })).getByText('Verification'),
    ).toBeTruthy();
    expect(screen.getByText(/Unlimited/)).toBeTruthy();
    expect(screen.getAllByRole('meter')).toHaveLength(3);
  });
});
