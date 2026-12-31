// @vitest-environment jsdom
// Quick start (PRD CAM-13, ADR-0064): estimate first, then create and prepare with the estimated
// run, the confirmation above the threshold, and the preparing card's stages.
import type { CampaignLeadRun, DiscoveryRun, MembershipSummary } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { LeadRunCard } from './lead-run-card';
import { QuickStartForm } from './campaign-quick-start';

vi.setConfig({ testTimeout: 30_000 });

const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/campaigns/new',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  push.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const WS = '00000000-0000-7000-8000-000000000001';
const USER = '00000000-0000-7000-8000-0000000000e1';
const PROFILE = '00000000-0000-7000-8000-0000000000b1';
const ICP = '00000000-0000-7000-8000-0000000000a1';
const RUN = '00000000-0000-7000-8000-0000000000d1';
const CAMPAIGN = '00000000-0000-7000-8000-0000000000c1';
const LEAD_RUN = '00000000-0000-7000-8000-0000000000f1';
const ALL = ['campaigns.edit', 'prospects.discover', 'drafts.generate'];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': status >= 400 ? 'application/problem+json' : 'application/json',
    },
  });

const icpOverview = {
  profiles: [
    {
      id: PROFILE,
      name: 'Acme',
      domain: 'acme.test',
      status: 'READY',
      summary: null,
      icps: [
        {
          id: ICP,
          name: 'Founders',
          status: 'ACTIVE',
          version: 1,
          firmographics: {},
          painPoints: [],
          rationale: null,
          leadsCount: 0,
          segments: [],
        },
      ],
    },
  ],
};

const progress = {
  companiesTotal: 0,
  companiesProcessed: 0,
  found: 0,
  new: 0,
  duplicates: 0,
  suppressed: 0,
  excluded: 0,
  percent: 0,
};

const discoveryRun = (over: { maxCompanies?: number; contacts?: number } = {}): DiscoveryRun => ({
  id: RUN,
  businessProfileId: PROFILE,
  icp: { id: ICP, name: 'Founders' },
  personaIds: [],
  provider: 'hunter',
  credentialSource: 'PLATFORM',
  status: 'AWAITING_CONFIRMATION',
  plan: {
    company: {
      industries: [],
      countries: [],
      employeeRanges: [],
      revenueRanges: [],
      technologies: [],
      keywords: [],
      excludeIndustries: [],
      excludeCountries: [],
      excludeDomains: [],
    },
    people: { seniorities: [], departments: [], titleKeywords: [] },
    maxCompanies: over.maxCompanies ?? 25,
    contactsPerCompany: 5,
  },
  estimate: {
    companiesMatching: 900,
    companiesToSearch: over.maxCompanies ?? 25,
    contacts: over.contacts ?? 125,
    verificationCredits: over.contacts ?? 125,
    credentialSource: 'PLATFORM',
    discoveryCredits: over.contacts ?? 125,
    providerSearches: 25,
    providerUnit: 'SEARCH',
    providerSearchesRemaining: null,
    ignored: [],
    requiresConfirmation: (over.contacts ?? 125) > 500,
    threshold: 500,
    estimatedAt: '2026-12-12T10:00:00.000Z',
  },
  estimateError: null,
  progress,
  cancelRequested: false,
  errorCode: null,
  errorMessage: null,
  createdAt: '2026-12-12T10:00:00.000Z',
  startedAt: null,
  finishedAt: null,
});

const leadRun = (over: Partial<CampaignLeadRun> = {}): CampaignLeadRun => ({
  id: LEAD_RUN,
  kind: 'QUICK_START',
  status: 'FINDING',
  tiers: ['A', 'B'],
  creditBudget: null,
  found: 0,
  enrolled: 0,
  draftsQueued: 0,
  failureCode: null,
  discovery: {
    id: RUN,
    status: 'RUNNING',
    progress: { ...progress, companiesTotal: 25, companiesProcessed: 7 },
  },
  createdAt: '2026-12-12T10:00:00.000Z',
  updatedAt: '2026-12-12T10:01:00.000Z',
  finishedAt: null,
  ...over,
});

function wrap(ui: ReactNode, permissions = ALL) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: 'OWNER',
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

const writes = () =>
  fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');

function route(opts: { contacts?: number } = {}) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/icps')) return json(200, icpOverview);
    if (url.endsWith('/mailboxes')) return json(200, { items: [], usage: { used: 0, limit: 1 } });
    if (url.endsWith('/discovery-runs') && method === 'POST')
      return json(201, discoveryRun({ contacts: opts.contacts ?? 125 }));
    if (url.endsWith(`/discovery-runs/${RUN}`) && method === 'PATCH') {
      const body = JSON.parse(String(init?.body)) as { plan: { maxCompanies: number } };
      return json(
        200,
        discoveryRun({ maxCompanies: body.plan.maxCompanies, contacts: opts.contacts }),
      );
    }
    if (url.endsWith('/campaigns/quick-start') && method === 'POST')
      return json(201, { campaignId: CAMPAIGN, run: leadRun() });
    return json(404, { type: 'about:blank', title: 'Not found', status: 404 });
  });
}

describe('QuickStartForm (CAM-13)', () => {
  it('estimates the credits by item, then creates and opens the campaign', async () => {
    route();
    wrap(<QuickStartForm />);
    await screen.findAllByText(/Founders · Acme/);
    fireEvent.click(screen.getByRole('button', { name: 'See estimate' }));
    const estimate = await screen.findByText('Estimate');
    const card = estimate.closest('[data-slot="card"]') as HTMLElement;
    // 125 contacts on our key: 125 + 125 + 125.
    expect(within(card).getByText('≤ 375')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: /Create and prepare/ }));
    await waitFor(() => expect(push).toHaveBeenCalledWith(`/acme/campaigns/${CAMPAIGN}`));
    const [, init] = writes().find(([url]) => String(url).endsWith('/campaigns/quick-start'))!;
    expect(JSON.parse(String(init?.body))).toMatchObject({
      name: 'Founders',
      icpId: ICP,
      businessProfileId: PROFILE,
      discoveryRunId: RUN,
      tiers: ['A', 'B'],
      confirmed: false,
    });
    expect(new Headers(init?.headers).get('idempotency-key')).toBeTruthy();
  });

  it('sizes the search and needs a confirmation above the threshold', async () => {
    route({ contacts: 600 });
    wrap(<QuickStartForm />);
    await screen.findAllByText(/Founders · Acme/);
    fireEvent.click(screen.getByRole('radio', { name: '100 companies' }));
    fireEvent.click(screen.getByRole('button', { name: 'See estimate' }));
    const create = await screen.findByRole('button', { name: /Create and prepare/ });
    const [, patch] = writes().find(([, i]) => i?.method === 'PATCH')!;
    expect(JSON.parse(String(patch?.body)).plan.maxCompanies).toBe(100);
    expect((create as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /I confirm the run/ }));
    expect((create as HTMLButtonElement).disabled).toBe(false);
  });

  it('explains the missing permissions instead of a dead form', () => {
    route();
    wrap(<QuickStartForm />, ['campaigns.edit']);
    expect(screen.getByText(/Your role can't do both/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'See estimate' })).toBeNull();
  });
});

describe('LeadRunCard (CAM-13 AC3)', () => {
  it('shows the stages of an open run with the search progress', async () => {
    fetchMock.mockImplementation(async () => json(200, { run: leadRun() }));
    wrap(<LeadRunCard campaignId={CAMPAIGN} editHref="/acme/campaigns/c/edit" />);
    expect(await screen.findByText('Preparing your campaign')).toBeTruthy();
    expect(screen.getByText(/Finding leads 7\/25/)).toBeTruthy();
  });

  it('links to the review queue when the drafts are ready', async () => {
    fetchMock.mockImplementation(async () =>
      json(200, {
        run: leadRun({
          status: 'DONE',
          found: 40,
          enrolled: 30,
          draftsQueued: 30,
          finishedAt: '2026-12-12T10:20:00.000Z',
        }),
      }),
    );
    wrap(<LeadRunCard campaignId={CAMPAIGN} editHref="/acme/campaigns/c/edit" />);
    const link = await screen.findByRole('link', { name: 'Review 30 drafts' });
    expect(link.getAttribute('href')).toBe(`/acme/campaigns/${CAMPAIGN}/review`);
  });

  it('says what went wrong and how to go on', async () => {
    fetchMock.mockImplementation(async () =>
      json(200, { run: leadRun({ status: 'FAILED', failureCode: 'NO_CREDITS' }) }),
    );
    wrap(<LeadRunCard campaignId={CAMPAIGN} editHref="/acme/campaigns/c/edit" />);
    expect(await screen.findByText(/Out of credits/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View credits' })).toBeTruthy();
  });
});
