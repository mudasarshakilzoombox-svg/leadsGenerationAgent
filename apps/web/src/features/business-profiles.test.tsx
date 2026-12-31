// @vitest-environment jsdom
// PRD BIZ-02 AC2 (progress that updates at least every 5 s) and BIZ-03 (review, "edited" marks,
// If-Match saves, Looks right) for the Website Analyst screens.
import type { AnalysisRun, BusinessProfileDetail, MembershipSummary } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JobProgress } from '@/components/job-progress';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { BusinessProfileView, pollInterval, profilePoll, progressOf } from './business-profiles';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/business-profiles/x',
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const run = (over: Partial<AnalysisRun> = {}): AnalysisRun => ({
  id: '00000000-0000-7000-8000-0000000000a1',
  businessProfileId: '00000000-0000-7000-8000-0000000000b1',
  status: 'CRAWLING',
  step: 'reading',
  source: 'CRAWL',
  pagesDiscovered: 20,
  pagesFetched: 5,
  maxPages: 25,
  errorCode: null,
  errorMessage: null,
  options: [],
  credits: 0,
  startedAt: null,
  finishedAt: null,
  createdAt: new Date().toISOString(),
  ...over,
});

const profile = (over: Partial<BusinessProfileDetail> = {}): BusinessProfileDetail => ({
  id: '00000000-0000-7000-8000-0000000000b1',
  name: 'Northwind',
  websiteUrl: 'https://northwind.example/',
  domain: 'northwind.example',
  status: 'DRAFT',
  summary: 'Demand forecasting for retailers.',
  valueProposition: 'Fewer stockouts',
  industriesServed: ['Grocery'],
  targetMarkets: [],
  differentiators: [],
  proofPoints: [
    {
      text: '32% fewer stockouts',
      kind: 'metric',
      sourceUrl: 'https://northwind.example/customers',
      unverified: true,
    },
  ],
  toneOfVoice: null,
  brandVoice: { avoidPhrases: [], preferredCta: null, signature: null },
  editedFields: ['summary'],
  offerings: [
    {
      id: '00000000-0000-7000-8000-0000000000c1',
      type: 'PRODUCT',
      name: 'Forecast Studio',
      description: null,
      keyFeatures: [],
      useCases: [],
      pricingNotes: null,
      targetCustomerNotes: null,
      origin: 'AI',
      archived: false,
      sortOrder: 0,
      unverified: false,
    },
  ],
  lastAnalyzedAt: '2026-11-29T10:00:00.000Z',
  archivedAt: null,
  rowVersion: 3,
  latestAnalysis: run({ status: 'COMPLETED', step: 'done' }),
  nextAnalysis: { credits: 20, free: false },
  ...over,
});

const PERMS = ['business.edit', 'analytics.view'];

function withWorkspace(ui: ReactNode, permissions = PERMS) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: 'MEMBER',
    permissions,
    workspace: { id: 'w1', name: 'Acme', slug: 'acme', status: 'TRIALING', planKey: 'trial' },
  };
  return render(
    <QueryClientProvider client={new QueryClient()}>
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

const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
  );

describe('analysis progress', () => {
  it('polls every 3 s, then every 5 s after 2 minutes, and stops when done (BIZ-02 AC2)', () => {
    const now = Date.now();
    expect(pollInterval(run({ createdAt: new Date(now - 10_000).toISOString() }), now)).toBe(3_000);
    expect(pollInterval(run({ createdAt: new Date(now - 200_000).toISOString() }), now)).toBe(
      5_000,
    );
    expect(pollInterval(run({ status: 'COMPLETED' }), now)).toBe(false);
    expect(pollInterval(null, now)).toBe(false);
  });

  it('keeps polling while the profile still says ANALYZING after a fast run finished', () => {
    const now = Date.now();
    // Profile read before the run finished, run read after: settle on the next poll.
    expect(
      profilePoll(
        profile({ status: 'ANALYZING', latestAnalysis: run({ status: 'COMPLETED' }) }),
        now,
      ),
    ).toBe(3_000);
    expect(
      profilePoll(profile({ status: 'DRAFT', latestAnalysis: run({ status: 'COMPLETED' }) }), now),
    ).toBe(false);
    expect(profilePoll(undefined, now)).toBe(false);
  });

  it('shows the step, page counts and percent, announced politely', () => {
    render(<JobProgress title="Analysing your website" {...progressOf(run())} />);
    // Once in the list of steps, once for screen readers.
    expect(screen.getAllByText('Reading site')).toHaveLength(2);
    expect(screen.getAllByText('5 of 20 pages').length).toBeGreaterThan(0);
    expect(screen.getByText('Understanding business')).toBeTruthy();
    const live = document.querySelector('[aria-live="polite"]');
    expect(live?.textContent).toBe('Reading site');
    expect(screen.getByText('19%')).toBeTruthy();
  });

  it('labels pasted text and the understanding step', () => {
    render(
      <JobProgress
        title="x"
        {...progressOf(run({ source: 'PASTED_TEXT', status: 'EXTRACTING', step: 'understanding' }))}
      />,
    );
    expect(screen.getByText('Reading your text')).toBeTruthy();
    expect(document.querySelector('[aria-live="polite"]')?.textContent).toBe(
      'Understanding business',
    );
  });
});

describe('profile review (BIZ-03)', () => {
  it('marks edited fields, flags unverified proof points and links their source', () => {
    withWorkspace(<BusinessProfileView initial={profile()} />);
    expect(screen.getAllByText('Edited')).toHaveLength(1);
    expect(screen.getByText(/Check this/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Source: \/customers/ }).getAttribute('href')).toBe(
      'https://northwind.example/customers',
    );
    expect(screen.getByRole('button', { name: /Looks right/ })).toBeTruthy();
  });

  it('saves only the changed fields with If-Match', async () => {
    fetchMock.mockImplementationOnce(() =>
      json(200, profile({ rowVersion: 4, editedFields: ['summary', 'valueProposition'] })),
    );
    withWorkspace(<BusinessProfileView initial={profile()} />);
    fireEvent.change(screen.getByLabelText('Value proposition'), {
      target: { value: 'Never run out' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'PATCH')).toBe(true),
    );
    const [url, init] = fetchMock.mock.calls.find(([, i]) => i?.method === 'PATCH')!;
    expect(url).toBe(
      '/api/v1/workspaces/w1/business-profiles/00000000-0000-7000-8000-0000000000b1',
    );
    expect(init?.method).toBe('PATCH');
    expect((init?.headers as Record<string, string>)['If-Match']).toBe('W/"3"');
    expect(JSON.parse(init?.body as string)).toEqual({ valueProposition: 'Never run out' });
  });

  it('is read-only without business.edit', () => {
    withWorkspace(<BusinessProfileView initial={profile()} />, ['analytics.view']);
    expect((screen.getByLabelText('Summary') as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Re-analyze/ })).toBeNull();
  });

  it('offers retry, paste and manual entry after a failed first analysis (BIZ-02 AC3)', () => {
    withWorkspace(
      <BusinessProfileView
        initial={profile({
          status: 'FAILED',
          lastAnalyzedAt: null,
          latestAnalysis: run({
            status: 'FAILED',
            step: 'failed',
            errorCode: 'SITE_UNREACHABLE',
            errorMessage: 'The site could not be reached.',
            options: ['retry', 'manual', 'paste'],
          }),
        })}
      />,
    );
    expect(screen.getByText(/couldn't analyse this website/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Try again/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Paste text instead' }));
    expect(screen.getByLabelText('Text')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Enter details manually' }).getAttribute('href')).toBe(
      '#profile-review',
    );
  });

  it('shows the cost before a priced re-analysis', () => {
    withWorkspace(<BusinessProfileView initial={profile()} />);
    fireEvent.click(screen.getByRole('button', { name: /Re-analyze/ }));
    expect(screen.getByText(/uses 20 credits/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use 20 credits' })).toBeTruthy();
  });
});

// ------------------------------------------------------------------ P1.2 editor

const offering = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  type: 'SERVICE' as const,
  name,
  description: null,
  keyFeatures: [],
  useCases: [],
  pricingNotes: null,
  targetCustomerNotes: null,
  origin: 'USER' as const,
  archived: false,
  sortOrder: 0,
  unverified: false,
  ...over,
});
const A = '00000000-0000-7000-8000-0000000000d1';
const B = '00000000-0000-7000-8000-0000000000d2';

describe('profile editor (P1.2)', () => {
  it('saves brand voice changes as a brandVoice patch with If-Match (BIZ-05)', async () => {
    fetchMock.mockImplementation((_, init) =>
      init?.method === 'PATCH' ? json(200, profile({ rowVersion: 4 })) : json(200, profile()),
    );
    withWorkspace(<BusinessProfileView initial={profile()} />);
    fireEvent.change(screen.getByLabelText('Preferred call to action'), {
      target: { value: 'Book a 15-minute call' },
    });
    fireEvent.change(screen.getByLabelText('Words and phrases to avoid'), {
      target: { value: 'synergy\n game-changer \n' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'PATCH')).toBe(true),
    );
    const [, init] = fetchMock.mock.calls.find(([, i]) => i?.method === 'PATCH')!;
    expect(JSON.parse(init?.body as string)).toEqual({
      brandVoice: {
        avoidPhrases: ['synergy', 'game-changer'],
        preferredCta: 'Book a 15-minute call',
      },
    });
  });

  it('shows archived profiles read-only with a Restore action', () => {
    withWorkspace(
      <BusinessProfileView initial={profile({ archivedAt: '2026-11-30T10:00:00.000Z' })} />,
    );
    expect(screen.getByText('This business is archived')).toBeTruthy();
    expect((screen.getByLabelText('Business name') as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByRole('button', { name: /Restore/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Re-analyze/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Add offering/ })).toBeNull();
  });

  it('reorders offerings optimistically and rolls back when the server refuses', async () => {
    const initial = profile({
      offerings: [offering(A, 'Audit'), offering(B, 'Training', { sortOrder: 1 })],
    });
    let refuse: (r: Response) => void = () => {};
    const held = new Promise<Response>((resolve) => (refuse = resolve));
    fetchMock.mockImplementation((_, init) => (init?.method === 'PUT' ? held : json(200, initial)));
    withWorkspace(<BusinessProfileView initial={initial} />);
    const names = () =>
      screen
        .getAllByRole('listitem')
        .map((li) => li.textContent ?? '')
        .filter((t) => /Audit|Training/.test(t));
    fireEvent.click(screen.getByRole('button', { name: 'Move Training up' }));
    await waitFor(() => expect(names()[0]).toContain('Training'));
    refuse(
      new Response(
        JSON.stringify({
          type: 'about:blank',
          title: 'Unprocessable',
          status: 422,
          code: 'UNPROCESSABLE',
          detail: 'Stale order.',
        }),
        { status: 422, headers: { 'content-type': 'application/problem+json' } },
      ),
    );
    await waitFor(() => expect(names()[0]).toContain('Audit'));
    const [url, init] = fetchMock.mock.calls.find(([, i]) => i?.method === 'PUT')!;
    expect(url).toContain('/offerings/order');
    expect(JSON.parse(init?.body as string)).toEqual({ ids: [B, A] });
  });

  it('validates the offering dialog and maps server field errors onto inputs', async () => {
    fetchMock.mockImplementation((_, init) =>
      init?.method === 'POST'
        ? json(422, {
            type: 'about:blank',
            title: 'Unprocessable',
            status: 422,
            code: 'VALIDATION_FAILED',
            detail: 'Check the fields.',
            errors: [{ pointer: '/name', code: 'too_big', message: 'Name is too long.' }],
          })
        : json(200, profile()),
    );
    withWorkspace(<BusinessProfileView initial={profile()} />);
    fireEvent.click(screen.getByRole('button', { name: /Add offering/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add offering' }));
    expect(await screen.findByText('Enter the offering name.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Consulting' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Add offering' }).at(-1)!);
    expect(await screen.findByText('Name is too long.')).toBeTruthy();
    // The dialog's submit never reaches the profile form.
    expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'PATCH')).toBe(false);
  });
});
