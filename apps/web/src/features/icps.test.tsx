// @vitest-environment jsdom
// PRD ICP-01 to ICP-03 (P1.3): searchable selects, hints, the versioned editor.
import type { IcpDetail, MembershipSummary } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChipInput, MultiSelect } from '@/components/multi-select';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { countryOptions } from '@/lib/countries';
import { GenerateIcpsDialog } from './icp-hints-dialog';
import { IcpEditorView, icpPatch } from './icps';

// The editor is the heaviest form in the app; under a full parallel `pnpm check` it needs headroom.
vi.setConfig({ testTimeout: 60_000 });
const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
  usePathname: () => '/acme/icps/x',
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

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
const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
  );

function wrap(ui: ReactNode, permissions = ['icp.edit', 'business.edit']) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: 'MEMBER',
    permissions,
    workspace: { id: 'w1', name: 'Acme', slug: 'acme', status: 'TRIALING', planKey: 'growth' },
  };
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TooltipProvider>
        <WorkspaceProvider
          user={{
            id: 'u',
            email: 'm@acme.test',
            name: 'M',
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

const ICP = '00000000-0000-7000-8000-0000000000f1';
const icp = (over: Partial<IcpDetail> = {}): IcpDetail => ({
  id: ICP,
  lineageId: ICP,
  businessProfileId: '00000000-0000-7000-8000-0000000000b1',
  name: 'Grocery chains',
  status: 'ACTIVE',
  version: 1,
  previousVersionId: null,
  offeringIds: [],
  firmographics: {
    industries: ['Retail'],
    employeeRanges: ['51-200'],
    revenueRanges: [],
    countries: ['GB'],
    technologies: [],
    keywords: [],
  },
  exclusions: { industries: [], countries: [], domains: [] },
  scoringWeights: { fit: 50, persona: 30, dataQuality: 20 },
  painPoints: ['Stockouts'],
  buyingTriggers: [],
  rationale: 'They lose margin to stockouts.',
  personas: [
    {
      id: '00000000-0000-7000-8000-0000000000a1',
      name: 'Planner',
      titleKeywords: ['Demand Planner'],
      seniorities: ['MANAGER'],
      departments: ['Supply chain'],
      painPoints: [],
      goals: [],
    },
  ],
  origin: 'AI',
  activatedAt: '2026-11-30T10:00:00.000Z',
  createdAt: '2026-11-30T09:00:00.000Z',
  updatedAt: '2026-11-30T10:00:00.000Z',
  rowVersion: 2,
  draftVersionId: null,
  ...over,
});

describe('searchable inputs', () => {
  it('filters all countries and toggles chips', () => {
    function Harness() {
      const [value, setValue] = useState<string[]>([]);
      return (
        <MultiSelect
          label="Countries"
          options={countryOptions()}
          value={value}
          onChange={setValue}
        />
      );
    }
    render(<Harness />);
    expect(countryOptions().length).toBeGreaterThan(240);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'germ' } });
    fireEvent.click(screen.getByLabelText('Germany'));
    expect(screen.getByRole('button', { name: 'Remove Germany' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Germany' }));
    expect(screen.queryByRole('button', { name: 'Remove Germany' })).toBeNull();
  });

  it('adds chips on Enter and comma, without duplicates', () => {
    function Harness() {
      const [value, setValue] = useState<string[]>([]);
      return <ChipInput label="Titles" value={value} onChange={setValue} />;
    }
    render(<Harness />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'CFO, Controller' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.change(input, { target: { value: 'cfo' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getAllByRole('button', { name: /Remove/ })).toHaveLength(2);
  });
});

describe('generate ICPs dialog (ICP-01 AC3)', () => {
  it('sends hints with an Idempotency-Key and shows the cost', async () => {
    fetchMock.mockImplementation(() =>
      json(202, {
        id: '00000000-0000-7000-8000-0000000000c1',
        businessProfileId: '00000000-0000-7000-8000-0000000000b1',
        status: 'QUEUED',
        trigger: 'MANUAL',
        step: 'queued',
        icpIds: [],
        credits: 5,
        errorCode: null,
        errorMessage: null,
        createdAt: '2026-11-30T10:00:00.000Z',
        finishedAt: null,
      }),
    );
    const started = vi.fn();
    wrap(
      <GenerateIcpsDialog
        open
        onOpenChange={() => {}}
        profileId="00000000-0000-7000-8000-0000000000b1"
        cost={{ credits: 5, free: false, freeRemaining: 0 }}
        onStarted={started}
      />,
    );
    expect(screen.getByText('This generation uses 5 credits.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Typical deal size'), { target: { value: '$20k' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use 5 credits' }));
    await waitFor(() => expect(started).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toContain(
      '/business-profiles/00000000-0000-7000-8000-0000000000b1/icp-generations',
    );
    expect((init?.headers as Record<string, string>)['Idempotency-Key']).toBeTruthy();
    expect(JSON.parse(init?.body as string)).toEqual({
      hints: {
        bestCustomers: [],
        dealSize: '$20k',
        countries: [],
        excludeCompanies: [],
        notes: null,
      },
    });
  });
});

describe('ICP editor (ICP-02, ICP-03)', () => {
  it('explains that saving an active ICP creates the next version, and opens it after saving', async () => {
    fetchMock.mockImplementation((url, init) =>
      String(url).endsWith('/scoring')
        ? json(200, {
            icpId: ICP,
            version: 1,
            status: 'ACTIVE',
            weights: { fit: 50, persona: 30, dataQuality: 20 },
            defaultWeights: { fit: 50, persona: 30, dataQuality: 20 },
            leads: { total: 0, pending: 0, onOlderVersions: 0 },
          })
        : init?.method === 'PATCH'
          ? json(
              200,
              icp({
                id: '00000000-0000-7000-8000-0000000000f2',
                version: 2,
                status: 'DRAFT',
                previousVersionId: ICP,
                name: 'UK grocery chains',
                rowVersion: 1,
              }),
            )
          : json(200, {
              data: [
                {
                  id: ICP,
                  version: 1,
                  status: 'ACTIVE',
                  name: 'Grocery chains',
                  activatedAt: null,
                  createdAt: '2026-11-30T09:00:00.000Z',
                },
              ],
            }),
    );
    wrap(<IcpEditorView initial={icp()} offerings={[]} />);
    expect(screen.getByText(/Saving changes creates version 2/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'UK grocery chains' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save as version 2' }));
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith('/acme/icps/00000000-0000-7000-8000-0000000000f2'),
    );
    const [, init] = fetchMock.mock.calls.find(([, i]) => i?.method === 'PATCH')!;
    expect((init?.headers as Record<string, string>)['If-Match']).toBe('W/"2"');
    expect(JSON.parse(init?.body as string)).toEqual({ name: 'UK grocery chains' });
  });

  it('is read-only for archived versions and for users without icp.edit', () => {
    fetchMock.mockImplementation(() => json(200, { data: [] }));
    wrap(<IcpEditorView initial={icp({ status: 'ARCHIVED' })} offerings={[]} />);
    expect((screen.getByLabelText('Name') as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByRole('button', { name: /Reactivate/ })).toBeTruthy();
    cleanup();
    wrap(<IcpEditorView initial={icp({ status: 'DRAFT' })} offerings={[]} />, ['analytics.view']);
    expect(screen.queryByRole('button', { name: /Activate/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Save/ })).toBeNull();
  });

  it('sends only the changed fields, and an empty rationale as null', () => {
    const values = {
      name: 'X',
      offeringIds: [],
      firmographics: icp().firmographics,
      exclusions: icp().exclusions,
      painPoints: [],
      buyingTriggers: [],
      rationale: '  ',
      personas: [],
      scoringWeights: { fit: 50, persona: 30, dataQuality: 20 },
    };
    expect(icpPatch(values, { rationale: true, name: true })).toEqual({
      rationale: null,
      name: 'X',
    });
  });
});
