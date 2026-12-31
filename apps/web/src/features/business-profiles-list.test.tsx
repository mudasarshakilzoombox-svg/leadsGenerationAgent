// @vitest-environment jsdom
// PRD BIZ-06 (P1.2): businesses against the plan limit, archive with confirmation.
import type { BusinessProfileList, MembershipSummary } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { BusinessProfilesListView } from './business-profiles-list';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/business-profiles',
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

const item = (id: string, name: string) => ({
  id,
  name,
  domain: `${name.toLowerCase()}.example`,
  websiteUrl: `https://${name.toLowerCase()}.example/`,
  status: 'READY' as const,
  archivedAt: null,
  lastAnalyzedAt: null,
  offeringsCount: 2,
  latestAnalysisStatus: null,
  rowVersion: 3,
});
const list = (over: Partial<BusinessProfileList> = {}): BusinessProfileList => ({
  data: [item('00000000-0000-7000-8000-0000000000e1', 'Alpha')],
  usage: { used: 1, limit: 3 },
  ...over,
});

function view(initial: BusinessProfileList, permissions = ['business.edit']) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: 'OWNER',
    permissions,
    workspace: { id: 'w1', name: 'Acme', slug: 'acme', status: 'TRIALING', planKey: 'growth' },
  };
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <WorkspaceProvider
          user={{
            id: 'u',
            email: 'o@acme.test',
            name: 'O',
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
          <BusinessProfilesListView initial={initial} />
        </WorkspaceProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

describe('businesses list (BIZ-06)', () => {
  it('shows usage and an add action while below the limit', () => {
    view(list());
    expect(screen.getByRole('meter')).toBeTruthy();
    expect(screen.getAllByRole('link', { name: /Add business/ }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('link', { name: 'Alpha' }).length).toBeGreaterThan(0);
  });

  it('replaces the add action with the limit panel at the plan limit', () => {
    view(list({ usage: { used: 3, limit: 3 } }));
    expect(screen.queryByRole('link', { name: /Add business/ })).toBeNull();
    expect(screen.getByText('Business profile limit reached (3 of 3)')).toBeTruthy();
  });

  it('archives after confirmation with If-Match', async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify(list()), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    view(list());
    fireEvent.click(
      screen.getAllByRole('button').find((b) => b.textContent?.trim() === 'Archive Alpha')!,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/archive'))).toBe(true),
    );
    const [, init] = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/archive'))!;
    expect((init?.headers as Record<string, string>)['If-Match']).toBe('W/"3"');
  });

  it('shows an empty state and no write actions for Read-only users', () => {
    view(list({ data: [], usage: { used: 0, limit: 3 } }), ['analytics.view']);
    expect(screen.getByText('No businesses yet')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Add business/ })).toBeNull();
  });
});
