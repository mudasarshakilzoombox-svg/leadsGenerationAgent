// @vitest-environment jsdom
// Draft review queue (PRD APR-01, CAM-05; ADR-0058): keyboard shortcuts, bulk approve skips
// drafts with blocking issues, lint excerpts highlighted, approve with If-Match, Members only in
// their own campaigns.
import type { CampaignSetup, DraftDetail, DraftListItem, MembershipSummary } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { isValidElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { approvableIds, DraftReviewView, highlight, reviewShortcut } from './draft-review';

vi.setConfig({ testTimeout: 30_000 });

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/campaigns/c/review',
  useSearchParams: () => new URLSearchParams(),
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
const STEP = '00000000-0000-7000-8000-000000000051';
const draftId = (n: number) => `00000000-0000-7000-8000-0000000001${String(n).padStart(2, '0')}`;

const item = (n: number, over: Partial<DraftListItem> = {}): DraftListItem => ({
  id: draftId(n),
  status: 'NEEDS_REVIEW',
  origin: 'AI',
  version: 1,
  subject: `Subject ${n}`,
  preview: 'Hi',
  hasBlockingIssues: false,
  blockingCount: 0,
  warningCount: 0,
  failureCode: null,
  step: { id: STEP, stepOrder: 1, intent: 'INTRO' },
  lead: { id: draftId(50 + n), tier: 'A', score: 90 },
  contact: { id: draftId(80 + n), fullName: `Lead ${n}`, title: 'COO', companyName: 'Acme' },
  rowVersion: 2,
  updatedAt: '2026-12-07T00:00:00.000Z',
  ...over,
});

const detail = (n: number, over: Partial<DraftDetail> = {}): DraftDetail => ({
  ...item(n),
  bodyText: `Hi Lead ${n}, we cut onboarding time by 40%.`,
  lintIssues: [],
  factsUsed: [
    {
      id: draftId(90),
      statement: 'Acme opened a second clinic.',
      sourceUrl: 'https://acme.example/news',
      sourceTitle: 'Acme news',
    },
  ],
  instructions: null,
  contact: { ...item(n).contact, email: null },
  editedBy: null,
  editedAt: null,
  approvedBy: null,
  approvedAt: null,
  campaign: { id: CAMPAIGN, name: 'Spring outreach', status: 'DRAFT', createdByUserId: USER },
  ...over,
});

const campaign = {
  id: CAMPAIGN,
  name: 'Spring outreach',
  status: 'DRAFT',
  autonomyLevel: 'L1',
  createdByUserId: USER,
} as unknown as CampaignSetup;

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
            id: roleKey === 'MEMBER' ? draftId(99) : USER,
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

function routes(
  rows: DraftListItem[],
  details: Record<string, DraftDetail>,
  summary: Record<string, unknown> = {},
) {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/drafts/summary')) {
      return json(200, {
        total: rows.length,
        byStatus: { NEEDS_REVIEW: rows.length },
        steps: [{ stepId: STEP, stepOrder: 1, intent: 'INTRO', byStatus: {} }],
        blocking: rows.filter((r) => r.hasBlockingIssues).length,
        withWarnings: 0,
        toGenerate: 0,
        creditsPerDraft: 1,
        creditsAvailable: 100,
        firstDayVolume: 10,
        step1Approved: 0,
        generationPaused: null,
        ...summary,
      });
    }
    if (url.endsWith('/drafts/approve-passing') && method === 'POST') {
      return json(200, {
        approved: 2,
        remaining: 0,
        excluded: { warnings: 1, blocking: 0, suspected: 1 },
      });
    }
    if (url.includes(`/campaigns/${CAMPAIGN}/drafts?`))
      return json(200, { data: rows, nextCursor: null });
    if (url.endsWith('/drafts/bulk-approve') && method === 'POST') {
      const ids = (JSON.parse(String(init?.body)) as { ids: string[] }).ids;
      return json(200, { approved: ids.length, skipped: [] });
    }
    const m = /\/drafts\/([0-9a-f-]{36})(\/approve)?$/.exec(url);
    if (m) {
      const d = details[m[1]!]!;
      return json(200, m[2] ? { ...d, status: 'APPROVED' } : d);
    }
    return json(404, { type: 'about:blank', title: 'Not found', status: 404 });
  });
}

const posts = () =>
  fetchMock.mock.calls.filter(([, init]) => init?.method && init.method !== 'GET');

describe('review queue helpers', () => {
  const key = (k: string, target: Partial<HTMLElement> = { tagName: 'DIV' }) =>
    reviewShortcut({
      key: k,
      target: {
        closest: () => null,
        isContentEditable: false,
        ...target,
      } as unknown as EventTarget,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
    });

  it('maps A/E/R/J/K/Esc and ignores typing (APR-01 AC1)', () => {
    expect(['a', 'E', 'r', 'j', 'k', 'Escape'].map((k) => key(k))).toEqual([
      'approve',
      'edit',
      'regenerate',
      'next',
      'previous',
      'escape',
    ]);
    expect(key('a', { tagName: 'TEXTAREA' })).toBeNull();
    expect(key('Escape', { tagName: 'INPUT' })).toBe('escape');
    expect(key('x')).toBeNull();
  });

  it('bulk approve sends only reviewable drafts without blocking issues (APR-01 AC2)', () => {
    const rows = [item(1), item(2, { hasBlockingIssues: true }), item(3, { status: 'APPROVED' })];
    expect(approvableIds(rows, new Set(rows.map((r) => r.id)))).toEqual([draftId(1)]);
  });

  it('highlights lint excerpts, blocking ones in red (CAM-05)', () => {
    const parts = highlight('We cut costs by 40% fast', [
      { code: 'UNSUPPORTED_CLAIM', severity: 'BLOCK', message: 'm', excerpt: '40%' },
    ]);
    const mark = parts.find((p) => isValidElement(p));
    expect(mark).toBeTruthy();
    expect(parts[0]).toBe('We cut costs by ');
    expect(parts[2]).toBe(' fast');
  });
});

describe('Approve all that pass (APR-01 AC5, ADR-0064)', () => {
  it('confirms the passing count and sends it as expectedCount', async () => {
    routes(
      [item(1), item(2), item(3, { warningCount: 1 })],
      {
        [draftId(1)]: detail(1),
        [draftId(2)]: detail(2),
        [draftId(3)]: detail(3),
      },
      { passing: 2, suspected: 1, withWarnings: 1 },
    );
    withWorkspace(<DraftReviewView campaign={campaign} />, ['drafts.generate', 'drafts.approve']);
    fireEvent.click(await screen.findByRole('button', { name: /Approve all that pass \(2\)/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/1 with warnings, 0 blocked and 1 flagged/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve 2' }));
    await waitFor(() =>
      expect(posts().some(([url]) => String(url).endsWith('/drafts/approve-passing'))).toBe(true),
    );
    const [, init] = posts().find(([url]) => String(url).endsWith('/drafts/approve-passing'))!;
    expect(JSON.parse(String(init?.body))).toEqual({ expectedCount: 2 });
  });

  it('is hidden without drafts.approve', async () => {
    routes([item(1)], { [draftId(1)]: detail(1) }, { passing: 1 });
    withWorkspace(<DraftReviewView campaign={campaign} />, ['drafts.generate']);
    await screen.findByRole('article', { name: 'Draft' });
    expect(screen.queryByRole('button', { name: /Approve all that pass/ })).toBeNull();
  });
});

describe('DraftReviewView', () => {
  it('opens the first draft with its facts and approves it with A and If-Match', async () => {
    routes([item(1), item(2)], { [draftId(1)]: detail(1), [draftId(2)]: detail(2) });
    withWorkspace(<DraftReviewView campaign={campaign} />, ['drafts.generate', 'drafts.approve']);
    const pane = await screen.findByRole('article', { name: 'Draft' });
    expect(await within(pane).findByText('Acme opened a second clinic.')).toBeTruthy();
    expect(
      within(pane)
        .getByRole('link', { name: /Acme news/ })
        .getAttribute('href'),
    ).toBe('https://acme.example/news');
    fireEvent.keyDown(window, { key: 'a' });
    await waitFor(() => expect(posts()).toHaveLength(1));
    const [url, init] = posts()[0]!;
    expect(String(url)).toContain(`/drafts/${draftId(1)}/approve`);
    expect(new Headers(init?.headers).get('if-match')).toBe('W/"2"');
  });

  it('cannot approve a draft with blocking issues; the issue is listed', async () => {
    const blocked = detail(1, {
      hasBlockingIssues: true,
      blockingCount: 1,
      lintIssues: [
        {
          code: 'UNSUPPORTED_CLAIM',
          severity: 'BLOCK',
          message: 'A number not in your docs.',
          excerpt: '40%',
        },
      ],
    });
    routes([item(1, { hasBlockingIssues: true })], { [draftId(1)]: blocked });
    withWorkspace(<DraftReviewView campaign={campaign} />, ['drafts.generate', 'drafts.approve']);
    expect(await screen.findByText('A number not in your docs.')).toBeTruthy();
    const approve = screen.getByRole('button', { name: /^Approve( A)?$/ }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    fireEvent.keyDown(window, { key: 'a' });
    expect(posts()).toHaveLength(0);
  });

  it('bulk approves the selected drafts', async () => {
    routes([item(1), item(2), item(3, { hasBlockingIssues: true })], {
      [draftId(1)]: detail(1),
    });
    withWorkspace(<DraftReviewView campaign={campaign} />, ['drafts.generate', 'drafts.approve']);
    fireEvent.click(await screen.findByLabelText('Select all loaded drafts'));
    fireEvent.click(screen.getByRole('button', { name: /^Approve 2/ }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(String(posts()[0]![1]?.body))).toEqual({ ids: [draftId(1), draftId(2)] });
  });

  it('a Member who did not create the campaign can edit but not approve', async () => {
    routes([item(1)], { [draftId(1)]: detail(1) });
    withWorkspace(
      <DraftReviewView campaign={campaign} />,
      ['drafts.generate', 'drafts.approve'],
      'MEMBER',
    );
    expect(await screen.findByText(/Only the person who created this campaign/)).toBeTruthy();
    expect(await screen.findByRole('button', { name: /Edit/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Approve( A)?$/ })).toBeNull();
  });

  it('shows "All caught up" when nothing waits', async () => {
    routes([], {});
    withWorkspace(<DraftReviewView campaign={campaign} />, ['drafts.generate', 'drafts.approve']);
    expect(await screen.findByText('All caught up. No drafts waiting.')).toBeTruthy();
  });
});
