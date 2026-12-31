// @vitest-environment jsdom
// PRD DISC-02/DISC-03 (P2.3, ADR-0047): plan → estimate → confirm → start, the run's live
// counters and outcomes, cancel, and the empty states (no provider, no active ICP, no access).
// ADR-0055: without a key of its own the workspace runs discovery on our key, paid in credits.
import type {
  DataSourceInfo,
  DiscoveryRun,
  IcpOverview,
  Integrations,
  MembershipSummary,
} from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { DiscoverView, DiscoveryRunView } from './discovery';
import { discoveryPoll } from './discovery-runs';

// Role queries over the large discovery form are slow in jsdom under a full parallel run.
vi.setConfig({ testTimeout: 60_000 });
const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
  usePathname: () => '/acme/find-leads/discover',
  useSearchParams: () => new URLSearchParams(),
}));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  // The contact meter asks by itself: unanswered here, so it takes no other answer (limits.test.tsx).
  vi.stubGlobal('fetch', ((url, init) =>
    String(url).endsWith('/billing')
      ? new Promise<Response>(() => undefined)
      : fetchMock(url, init)) as typeof fetch);
  fetchMock.mockReset();
  push.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const reply = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
    }),
  );

const OWNER = ['prospects.discover', 'integrations.manage', 'billing.manage', 'analytics.view'];
const READER = ['analytics.view'];
const ICP_ID = '00000000-0000-7000-8000-0000000000c1';
const PERSONA_ID = '00000000-0000-7000-8000-0000000000d1';
const RUN_ID = '00000000-0000-7000-8000-0000000000e1';

const overview = (status = 'ACTIVE'): IcpOverview => ({
  profiles: [
    {
      id: '00000000-0000-7000-8000-0000000000b1',
      name: 'Brightdesk',
      domain: 'brightdesk.test',
      status: 'READY',
      summary: null,
      icps: [
        {
          id: ICP_ID,
          name: 'Support teams',
          status,
          version: 1,
          firmographics: {},
          painPoints: [],
          rationale: null,
          leadsCount: 0,
          segments: [
            { id: PERSONA_ID, name: 'Support leaders', titleKeywords: [], seniorities: [] },
          ],
        },
      ],
    },
  ],
});

const integrations = (providerStatus: string | null = 'ACTIVE'): Integrations =>
  ({
    providers: providerStatus
      ? [
          {
            id: '00000000-0000-7000-8000-0000000000f1',
            provider: 'hunter',
            category: 'DATA',
            status: providerStatus,
            secretHint: 'abcd',
            lastUsedAt: null,
            lastTestedAt: null,
            lastErrorAt: null,
            lastErrorCode: null,
            lastErrorMessage: providerStatus === 'ERROR' ? 'Hunter rejected this key.' : null,
            createdAt: '2026-12-01T10:00:00.000Z',
          },
        ]
      : [],
    catalog: [
      {
        key: 'hunter',
        name: 'Hunter',
        category: 'DATA',
        description: '',
        docsUrl: '',
        keyLabel: 'Hunter API key',
      },
    ],
    mailboxes: [],
    calendars: [],
    domains: [],
  }) as unknown as Integrations;

const dataSource = (
  source: DataSourceInfo['source'] = 'BYOK',
  status: DataSourceInfo['status'] = source === 'BYOK' ? 'ACTIVE' : null,
): DataSourceInfo => ({
  source,
  provider: 'hunter',
  providerName: 'Hunter',
  status,
  creditsPerContact: source === 'PLATFORM' ? 1 : 0,
  creditsPerCompany: source === 'PLATFORM' ? 1 : 0,
});

const run = (over: Partial<DiscoveryRun> = {}): DiscoveryRun => ({
  id: RUN_ID,
  businessProfileId: '00000000-0000-7000-8000-0000000000b1',
  icp: { id: ICP_ID, name: 'Support teams' },
  personaIds: [PERSONA_ID],
  provider: 'hunter',
  credentialSource: 'BYOK',
  status: 'AWAITING_CONFIRMATION',
  plan: {
    company: {
      industries: ['Software'],
      countries: ['US'],
      employeeRanges: ['51-200'],
      revenueRanges: ['10M-50M'],
      technologies: [],
      keywords: ['help desk'],
      excludeIndustries: [],
      excludeCountries: [],
      excludeDomains: [],
    },
    people: { seniorities: ['DIRECTOR'], departments: ['Customer success'], titleKeywords: [] },
    maxCompanies: 50,
    contactsPerCompany: 5,
  },
  estimate: {
    companiesMatching: 1284,
    companiesToSearch: 12,
    contacts: 50,
    verificationCredits: 50,
    credentialSource: 'BYOK',
    discoveryCredits: 0,
    providerSearches: 10,
    providerUnit: 'SEARCH',
    providerSearchesRemaining: 22,
    ignored: ['Revenue range (Hunter has no revenue filter).'],
    requiresConfirmation: false,
    threshold: 500,
    estimatedAt: '2026-12-02T10:00:00.000Z',
  },
  estimateError: null,
  progress: {
    companiesTotal: 0,
    companiesProcessed: 0,
    found: 0,
    new: 0,
    duplicates: 0,
    suppressed: 0,
    excluded: 0,
    percent: 0,
  },
  cancelRequested: false,
  errorCode: null,
  errorMessage: null,
  createdAt: '2026-12-02T10:00:00.000Z',
  startedAt: null,
  finishedAt: null,
  ...over,
});

function wrap(ui: ReactNode, permissions: string[] = OWNER) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: permissions.includes('billing.manage') ? 'OWNER' : 'READ_ONLY',
    permissions: permissions as MembershipSummary['permissions'],
    workspace: { id: 'w1', name: 'Acme', slug: 'acme', status: 'TRIALING', planKey: 'trial' },
  };
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
      }
    >
      <TooltipProvider>
        <WorkspaceProvider
          user={{
            id: 'u',
            email: 'a@acme.test',
            name: 'A',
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

describe('DiscoverView (DISC-02)', () => {
  it('asks to connect a data provider only when no key can be used', () => {
    wrap(
      <DiscoverView
        overview={overview()}
        integrations={integrations(null)}
        dataSource={dataSource('NONE')}
      />,
    );
    expect(screen.getByText('Connect a data provider first')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to Channels' }).getAttribute('href')).toBe(
      '/acme/integrations',
    );
  });

  it('shows the provider message when the key needs attention', () => {
    wrap(
      <DiscoverView
        overview={overview()}
        integrations={integrations('ERROR')}
        dataSource={dataSource('BYOK', 'ERROR')}
      />,
    );
    expect(screen.getByText('Your data provider key needs attention')).toBeTruthy();
    expect(screen.getByText('Hunter rejected this key.')).toBeTruthy();
  });

  it('asks to activate an ICP when none is active', () => {
    wrap(
      <DiscoverView
        overview={overview('DRAFT')}
        integrations={integrations()}
        dataSource={dataSource()}
      />,
    );
    expect(screen.getByText('Activate an ICP first')).toBeTruthy();
  });

  it('is read-only for members without prospects.discover', () => {
    wrap(
      <DiscoverView
        overview={overview()}
        integrations={integrations()}
        dataSource={dataSource()}
      />,
      READER,
    );
    expect(screen.getByText(/You don.t have access to discovery/)).toBeTruthy();
  });

  it('builds the plan, shows the estimate, then starts the run', async () => {
    fetchMock.mockImplementationOnce(() => reply(run(), 201));
    wrap(
      <DiscoverView
        overview={overview()}
        integrations={integrations()}
        dataSource={dataSource()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Build search plan' }));
    await screen.findByText('Companies matching');
    expect(screen.getByText('1,284')).toBeTruthy();
    expect(screen.getByText('10 of 22 left')).toBeTruthy();
    expect(screen.getByText('Not used by Hunter')).toBeTruthy();
    const [createUrl, createInit] = fetchMock.mock.calls[0]!;
    expect(createUrl).toBe('/api/v1/workspaces/w1/discovery-runs');
    expect(JSON.parse(String(createInit?.body))).toEqual({ icpId: ICP_ID });
    expect((createInit?.headers as Record<string, string>)['Idempotency-Key']).toBeTruthy();

    fetchMock.mockImplementationOnce(() => reply(run({ status: 'QUEUED' }), 202));
    fireEvent.click(screen.getByRole('button', { name: 'Run discovery' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith(`/acme/find-leads/runs/${RUN_ID}`));
    const [startUrl, startInit] = fetchMock.mock.calls[1]!;
    expect(startUrl).toBe(`/api/v1/workspaces/w1/discovery-runs/${RUN_ID}/start`);
    expect(JSON.parse(String(startInit?.body))).toEqual({ confirmed: false });
  });

  it('requires the confirmation box above the threshold (AC3)', async () => {
    const big = run();
    big.estimate = { ...big.estimate!, contacts: 1000, requiresConfirmation: true };
    fetchMock.mockImplementationOnce(() => reply(big, 201));
    wrap(
      <DiscoverView
        overview={overview()}
        integrations={integrations()}
        dataSource={dataSource()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Build search plan' }));
    const start = await screen.findByRole('button', { name: 'Run discovery' });
    expect((start as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /may add up to 1,000 contacts/ }));
    expect((start as HTMLButtonElement).disabled).toBe(false);
  });

  it('runs on our key without one of its own and shows the cost in credits (ADR-0055)', async () => {
    const platform = run({ credentialSource: 'PLATFORM' });
    platform.estimate = {
      ...platform.estimate!,
      credentialSource: 'PLATFORM',
      discoveryCredits: 40,
      providerSearchesRemaining: null,
      requiresConfirmation: true,
    };
    fetchMock.mockImplementation((url) =>
      String(url).endsWith('/billing/credits')
        ? reply({
            available: 20,
            reserved: 0,
            granted: 150,
            usedPercent: 87,
            level: 'low',
            grants: [],
          })
        : reply(platform, 201),
    );
    wrap(
      <DiscoverView
        overview={overview()}
        integrations={integrations(null)}
        dataSource={dataSource('PLATFORM')}
      />,
    );
    expect(screen.queryByText('Connect a data provider first')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Build search plan' }));
    expect(await screen.findByText('Discovery credits (up to)')).toBeTruthy();
    expect(screen.getByText('40 credits')).toBeTruthy();
    expect(screen.queryByText(/searches \(up to\)/)).toBeNull();
    expect(await screen.findByText(/You have 20 credits/)).toBeTruthy();
    expect(screen.getByText(/stops when they run out/)).toBeTruthy();
    expect(
      screen.getByRole('checkbox', { name: /use up to 40 credits, 1 per new contact found/ }),
    ).toBeTruthy();
  });

  it('labels a per-contact provider such as Apollo in its credits (ADR-0056)', async () => {
    const apollo = run();
    apollo.estimate = {
      ...apollo.estimate!,
      providerSearches: 50,
      providerUnit: 'CREDIT',
      providerSearchesRemaining: null,
      requiresConfirmation: true,
    };
    fetchMock.mockImplementationOnce(() => reply(apollo, 201));
    wrap(
      <DiscoverView
        overview={overview()}
        integrations={integrations()}
        dataSource={{ ...dataSource(), provider: 'apollo', providerName: 'Apollo' }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Build search plan' }));
    expect(await screen.findByText('Apollo credits (up to)')).toBeTruthy();
    expect(screen.getByText(/Apollo charges your own plan for each email it reveals/)).toBeTruthy();
    expect(
      screen.getByRole('checkbox', { name: /use up to 50 credits from my Apollo plan/ }),
    ).toBeTruthy();
  });

  it('shows why an estimate failed', async () => {
    fetchMock.mockImplementationOnce(() =>
      reply(
        run({
          status: 'PLANNED',
          estimate: null,
          estimateError: {
            code: 'PLAN_LIMITED',
            message: 'Your data provider plan does not include company search.',
          },
        }),
        201,
      ),
    );
    wrap(
      <DiscoverView
        overview={overview()}
        integrations={integrations()}
        dataSource={dataSource()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Build search plan' }));
    expect(await screen.findByText("We couldn't estimate this search")).toBeTruthy();
    expect(
      (screen.getByRole('button', { name: 'Run discovery' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe('DiscoveryRunView (DISC-03)', () => {
  const progress = {
    companiesTotal: 12,
    companiesProcessed: 5,
    found: 25,
    new: 20,
    duplicates: 3,
    suppressed: 1,
    excluded: 1,
    percent: 41,
  };

  it('shows live counters and lets the user cancel a running run (AC1, AC5)', async () => {
    const running = run({ status: 'RUNNING', startedAt: new Date().toISOString(), progress });
    wrap(<DiscoveryRunView initial={running} />);
    expect(screen.getByText('Discovering leads')).toBeTruthy();
    expect(screen.getByText('5 of 12 companies')).toBeTruthy();
    expect(screen.getByText('1 suppressed · 1 excluded')).toBeTruthy();
    fetchMock.mockImplementationOnce(() => reply({ ...running, cancelRequested: true }, 202));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel run' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(
      Array.from(dialog.querySelectorAll('button')).find((b) => b.textContent === 'Cancel run')!,
    );
    expect(await screen.findByText(/Stopping after the current company/)).toBeTruthy();
    expect(fetchMock.mock.calls[0]![0]).toBe(
      `/api/v1/workspaces/w1/discovery-runs/${RUN_ID}/cancel`,
    );
  });

  it('summarises a finished run with a link to its leads', () => {
    wrap(
      <DiscoveryRunView
        initial={run({ status: 'COMPLETED', progress: { ...progress, percent: 100 } })}
      />,
    );
    expect(screen.getByText('Discovery finished')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View leads' }).getAttribute('href')).toBe(
      `/acme/find-leads?run=${RUN_ID}`,
    );
  });

  it('explains a run that ran out of credits with a link to Billing (ADR-0055)', () => {
    wrap(
      <DiscoveryRunView
        initial={run({
          status: 'COMPLETED',
          credentialSource: 'PLATFORM',
          errorCode: 'NO_CREDITS',
          errorMessage: 'Stopped because your credits ran out. Results found so far are kept.',
          progress,
        })}
      />,
    );
    expect(screen.getByText(/your credits ran out/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View credits' }).getAttribute('href')).toBe(
      '/acme/billing',
    );
  });

  it('explains a failed run and keeps the partial results visible', () => {
    wrap(
      <DiscoveryRunView
        initial={run({
          status: 'FAILED',
          errorCode: 'QUOTA_EXHAUSTED',
          errorMessage: 'Your data provider plan is out of searches for this period.',
          progress,
        })}
      />,
    );
    expect(screen.getByText('Discovery stopped')).toBeTruthy();
    expect(
      screen.getByText(/out of searches.*20 new leads found before it stopped are kept/),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Check your data provider' })).toBeTruthy();
  });

  it('polls only while active, backing off after two minutes', () => {
    const now = Date.parse('2026-12-02T10:10:00Z');
    expect(discoveryPoll(run({ status: 'RUNNING', startedAt: '2026-12-02T10:09:30Z' }), now)).toBe(
      3_000,
    );
    expect(discoveryPoll(run({ status: 'RUNNING', startedAt: '2026-12-02T10:00:00Z' }), now)).toBe(
      10_000,
    );
    expect(discoveryPoll(run({ status: 'COMPLETED' }), now)).toBe(false);
  });
});
