// @vitest-environment jsdom
// PRD SCO-01 to SCO-05 (P2.8, ADR-0052): the lead score card (breakdown, reasons, override,
// disqualify, roles), the score cell, the ICP weights editor and the rescore progress card, and
// bulk "Add to list" from Find Leads.
import type { IcpScoring, LeadItem, LeadScoreCard, MembershipSummary } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { FindLeadsView } from './records/find-leads';
import { IcpScoringCard } from './icp-scoring-card';
import { ScoringWeightsField, weightsError } from './scoring';
import { LeadScoreCell } from './lead-score';
import { LeadScoresCard } from './lead-scores-card';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/leads',
  useSearchParams: () => new URLSearchParams(),
}));
const toastSuccess = vi.fn();
const toastError = vi.fn();
vi.mock('sonner', () => ({
  toast: { success: (m: string) => toastSuccess(m), error: (m: string) => toastError(m) },
}));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  toastSuccess.mockReset();
  toastError.mockReset();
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

const EDITOR = ['contacts.edit'];
const READER = ['analytics.view'];

function wrap(ui: ReactNode, permissions: string[] = EDITOR) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: permissions.includes('contacts.edit') ? 'MEMBER' : 'READ_ONLY',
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

const LEAD = '00000000-0000-7000-8000-0000000000d1';
const CONTACT = '00000000-0000-7000-8000-0000000000c1';
const ICP = '00000000-0000-7000-8000-0000000000f1';
const card = (over: Partial<LeadScoreCard> = {}): LeadScoreCard => ({
  id: LEAD,
  icp: { id: ICP, name: 'Grocery chains', version: 2 },
  stage: 'NEW',
  tier: 'B',
  computedTier: 'B',
  score: 72,
  scoredAt: '2026-12-04T10:00:00.000Z',
  scoringPending: false,
  breakdown: {
    fit: 80,
    persona: 70,
    dataQuality: 55,
    weights: { fit: 50, persona: 30, dataQuality: 20 },
    reasons: [
      { component: 'fit', code: 'INDUSTRY', outcome: 'MATCH', text: 'Industry matches: Retail' },
      {
        component: 'fit',
        code: 'SIZE',
        outcome: 'MISS',
        text: 'Company size 900 outside 51–200',
      },
      { component: 'dataQuality', code: 'EMAIL', outcome: 'UNKNOWN', text: 'Email not verified' },
    ],
  },
  persona: 'Planner',
  override: null,
  disqualified: null,
  history: [
    { score: 72, tier: 'B', icpVersion: 2, computedAt: '2026-12-04T10:00:00.000Z' },
    { score: 64, tier: 'B', icpVersion: 1, computedAt: '2026-12-03T10:00:00.000Z' },
  ],
  ...over,
});

describe('LeadScoresCard (SCO-02, SCO-03)', () => {
  it('shows the parts with their weights, the reasons and the history', () => {
    wrap(<LeadScoresCard contactId={CONTACT} leads={[card()]} />);
    expect(screen.getByText('Grocery chains')).toBeTruthy();
    expect(screen.getByText('(50% of the score)')).toBeTruthy();
    expect(screen.getByText('(30% of the score)')).toBeTruthy();
    expect(screen.getByText('(20% of the score)')).toBeTruthy();
    const reasons = screen.getByRole('list', { name: 'Score reasons' });
    expect(within(reasons).getByText('Industry matches: Retail')).toBeTruthy();
    expect(within(reasons).getByText('Matches:')).toBeTruthy();
    expect(within(reasons).getByText('Does not match:')).toBeTruthy();
    expect(screen.getByText('Score history')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Override tier/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Disqualify/ })).toBeTruthy();
  });

  it('a Read-only member sees the score but no actions', () => {
    wrap(<LeadScoresCard contactId={CONTACT} leads={[card()]} />, READER);
    expect(screen.getByText('Industry matches: Retail')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Override tier/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Disqualify/ })).toBeNull();
  });

  it('shows the empty and pending states', () => {
    const { unmount } = wrap(<LeadScoresCard contactId={CONTACT} leads={[]} />);
    expect(screen.getByText(/Not a lead for any ICP yet/)).toBeTruthy();
    unmount();
    wrap(
      <LeadScoresCard
        contactId={CONTACT}
        leads={[card({ tier: null, score: null, breakdown: null, scoringPending: true })]}
      />,
    );
    expect(screen.getByText('Scoring…')).toBeTruthy();
  });

  it('overrides the tier with a required reason, then shows who set it', async () => {
    wrap(<LeadScoresCard contactId={CONTACT} leads={[card()]} />);
    fireEvent.click(screen.getByRole('button', { name: /Override tier/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Set tier' }));
    expect(await within(dialog).findByText('Give a reason.')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockImplementationOnce(() =>
      reply(
        card({
          override: {
            tier: 'B',
            reason: 'Met at a fair',
            byName: 'Olivia Owner',
            at: '2026-12-04T11:00:00.000Z',
          },
        }),
      ),
    );
    fireEvent.change(within(dialog).getByLabelText('Reason'), {
      target: { value: '  Met at a fair ' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Set tier' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(`/api/v1/workspaces/w1/leads/${LEAD}/tier-override`);
    expect(init!.method).toBe('PUT');
    expect(JSON.parse(String(init!.body))).toEqual({ tier: 'B', reason: 'Met at a fair' });
    expect(await screen.findByText(/set by Olivia Owner/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Clear override/ })).toBeTruthy();
    expect(toastSuccess).toHaveBeenCalledWith('Tier set to B.');
  });

  it('disqualifies, then offers Requalify', async () => {
    wrap(<LeadScoresCard contactId={CONTACT} leads={[card()]} />);
    fireEvent.click(screen.getByRole('button', { name: /Disqualify/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Reason'), {
      target: { value: 'Competitor' },
    });
    fetchMock.mockImplementationOnce(() =>
      reply(
        card({
          stage: 'DISQUALIFIED',
          disqualified: { reason: 'Competitor', at: '2026-12-04T11:00:00.000Z' },
        }),
      ),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Disqualify' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(`/api/v1/workspaces/w1/leads/${LEAD}/disqualify`);
    expect(JSON.parse(String(init!.body))).toEqual({ reason: 'Competitor' });
    expect(await screen.findByRole('button', { name: /Requalify/ })).toBeTruthy();
    expect(screen.getByText(/skipped when enrolling campaigns/)).toBeTruthy();
  });
});

describe('LeadScoreCell', () => {
  const item = (over: Partial<LeadItem> = {}): LeadItem =>
    ({
      id: LEAD,
      tier: 'A',
      score: 86,
      stage: 'NEW',
      tierOverridden: false,
      scoringPending: false,
      topReasons: [
        { component: 'fit', code: 'INDUSTRY', outcome: 'MATCH', text: 'Industry matches: Retail' },
      ],
      ...over,
    }) as LeadItem;

  it('names the top reasons for screen readers and flags overrides and disqualified leads', () => {
    wrap(<LeadScoreCell lead={item({ tierOverridden: true, stage: 'DISQUALIFIED' })} />);
    expect(screen.getByRole('button', { name: /Industry matches: Retail/ })).toBeTruthy();
    expect(screen.getByText('Overridden')).toBeTruthy();
    expect(screen.getByText('Disqualified')).toBeTruthy();
  });

  it('shows Scoring… for a lead that has no score yet', () => {
    wrap(
      <LeadScoreCell
        lead={item({ tier: null, score: null, topReasons: [], scoringPending: true })}
      />,
    );
    expect(screen.getByText('Scoring…')).toBeTruthy();
  });
});

describe('Scoring weights (SCO-01 AC2)', () => {
  it('validates whole numbers that add up to 100', () => {
    expect(weightsError({ fit: 50, persona: 30, dataQuality: 20 })).toBeNull();
    expect(weightsError({ fit: 50, persona: 30, dataQuality: 30 })).toMatch(/add up to 110/);
    expect(weightsError({ fit: 50.5, persona: 29.5, dataQuality: 20 })).toMatch(/whole numbers/);
    expect(weightsError({ fit: Number.NaN, persona: 30, dataQuality: 20 })).toMatch(
      /whole numbers/,
    );
  });

  it('shows the live total and resets to the defaults', () => {
    function Harness() {
      const [w, setW] = useState({ fit: 50, persona: 30, dataQuality: 20 });
      return <ScoringWeightsField value={w} onChange={setW} />;
    }
    wrap(<Harness />);
    expect(screen.getByText('Total 100%')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Reset to defaults/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('Company fit (%)'), { target: { value: '60' } });
    expect(screen.getByRole('alert').textContent).toMatch(/add up to 110/);
    fireEvent.click(screen.getByRole('button', { name: /Reset to defaults/ }));
    expect(screen.getByText('Total 100%')).toBeTruthy();
  });
});

describe('IcpScoringCard (SCO-04)', () => {
  const scoring = (over: Partial<IcpScoring['leads']> = {}): IcpScoring => ({
    icpId: ICP,
    version: 2,
    status: 'ACTIVE',
    weights: { fit: 50, persona: 30, dataQuality: 20 },
    defaultWeights: { fit: 50, persona: 30, dataQuality: 20 },
    leads: { total: 4, pending: 0, onOlderVersions: 3, ...over },
  });

  it('offers rescoring with the new version and shows progress while leads are pending', async () => {
    fetchMock.mockImplementation((url, init) =>
      init?.method === 'POST'
        ? reply(scoring({ total: 7, pending: 5, onOlderVersions: 0 }), 202)
        : reply(scoring()),
    );
    wrap(<IcpScoringCard icpId={ICP} />);
    const button = await screen.findByRole('button', { name: 'Rescore with version 2' });
    expect(screen.getByText(/3 still keep the score of an earlier version/)).toBeTruthy();
    fireEvent.click(button);
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'POST')).toBe(true),
    );
    const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(String(post[0])).toBe('/api/v1/workspaces/w1/leads/rescore');
    expect(JSON.parse(String(post[1]!.body))).toEqual({ icpId: ICP });
    expect(await screen.findByText('Scoring leads')).toBeTruthy();
    expect(screen.getByText('2 of 7 leads')).toBeTruthy();
  });

  it('a Read-only member sees the counts without the rescore button', async () => {
    fetchMock.mockImplementation(() => reply(scoring({ onOlderVersions: 0 })));
    wrap(<IcpScoringCard icpId={ICP} />, READER);
    expect(await screen.findByText('4 leads are scored with version 2.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Rescore/ })).toBeNull();
  });
});

describe('Find Leads (SCO-05)', () => {
  const lead = (id: string, name: string): LeadItem =>
    ({
      id,
      contact: {
        id: CONTACT,
        fullName: name,
        email: null,
        title: 'Planner',
        emailStatus: 'VALID',
      },
      company: null,
      icp: { id: ICP, name: 'Grocery chains' },
      tier: 'A',
      score: 85,
      stage: 'NEW',
      tierOverridden: false,
      scoringPending: false,
      topReasons: [],
      createdAt: '2026-12-04T10:00:00.000Z',
    }) as unknown as LeadItem;
  const L1 = '00000000-0000-7000-8000-0000000000e1';
  const L2 = '00000000-0000-7000-8000-0000000000e2';

  it('selects scored leads and adds them to a list', async () => {
    fetchMock.mockImplementation(() => reply({ data: [], nextCursor: null }));
    wrap(
      <FindLeadsView
        initial={{ data: [lead(L1, 'Ann Lee'), lead(L2, 'Bo Chen')], nextCursor: null }}
        runs={{ data: [], nextCursor: null }}
        imports={{ data: [], nextCursor: null }}
      />,
    );
    expect(screen.getByRole('combobox', { name: 'Sort leads' })).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all on this page' }));
    const bar = screen.getByRole('region', { name: 'Bulk actions' });
    expect(within(bar).getByText('2 selected')).toBeTruthy();
    fireEvent.click(within(bar).getByRole('button', { name: /Add to list/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Add 2 leads to a list')).toBeTruthy();
    // Leads keep their ICP: no ICP picker.
    expect(within(dialog).queryByText('ICP')).toBeNull();
  });

  it('Read-only members cannot select leads', () => {
    wrap(
      <FindLeadsView
        initial={{ data: [lead(L1, 'Ann Lee')], nextCursor: null }}
        runs={{ data: [], nextCursor: null }}
        imports={{ data: [], nextCursor: null }}
      />,
      READER,
    );
    expect(screen.queryByRole('checkbox', { name: 'Select all on this page' })).toBeNull();
  });
});
