// @vitest-environment jsdom
// PRD BIL-03 (P2.2, ADR-0046): the Billing credits section and the in-app low/empty notices.
import type { CreditBalance, CreditHistoryPage, MembershipSummary } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreditsBanner } from '@/components/shell/credits-banner';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { CreditsSection } from './billing-credits';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/billing',
}));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  window.sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const json = (body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );

const OWNER = [
  'billing.manage',
  'workspace.settings',
  'analytics.view',
] as MembershipSummary['permissions'];
const ADMIN = ['workspace.settings', 'analytics.view'];
const MEMBER = ['analytics.view'];

const balance = (over: Partial<CreditBalance> = {}): CreditBalance => ({
  available: 150,
  reserved: 0,
  granted: 150,
  usedPercent: 0,
  level: 'ok',
  grants: [
    {
      id: '00000000-0000-7000-8000-0000000000a1',
      source: 'TRIAL',
      granted: 150,
      remaining: 150,
      expiresAt: '2026-12-16T00:00:00.000Z',
    },
  ],
  ...over,
});
const entry = (i: number, over: Partial<CreditHistoryPage['data'][number]> = {}) => ({
  id: `00000000-0000-7000-8000-0000000000${(10 + i).toString()}`,
  action: 'WEBSITE_ANALYSIS',
  credits: 20,
  status: 'SETTLED' as const,
  releaseReason: null,
  note: null,
  reference: null,
  createdAt: '2026-12-02T10:00:00.000Z',
  ...over,
});

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });

function page(ui: ReactNode, permissions: string[] = OWNER, client = newClient()) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: permissions.includes('billing.manage')
      ? 'OWNER'
      : permissions.includes('workspace.settings')
        ? 'ADMIN'
        : 'MEMBER',
    permissions,
    workspace: { id: 'w1', name: 'Acme', slug: 'acme', status: 'TRIALING', planKey: 'trial' },
  };
  return (
    <QueryClientProvider client={client}>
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
    </QueryClientProvider>
  );
}

const wrap = (ui: ReactNode, permissions?: string[]) => render(page(ui, permissions));

describe('CreditsSection', () => {
  it('shows available and held credits, grants in spend order and history with load more', async () => {
    fetchMock.mockImplementation(() =>
      json({ data: [entry(3, { status: 'RELEASED', releaseReason: 'FAILED' })], nextCursor: null }),
    );
    wrap(
      <CreditsSection
        initialBalance={balance({ available: 110, reserved: 20, usedPercent: 26 })}
        initialHistory={{
          data: [entry(1), entry(2, { action: 'ICP_GENERATION', credits: 5 })],
          nextCursor: 'c1',
        }}
      />,
    );
    expect(screen.getByText('110')).toBeTruthy();
    expect(screen.getByText(/20 credits are held by work in progress/)).toBeTruthy();
    expect(screen.getByText('Trial credits')).toBeTruthy();
    expect(screen.getAllByText('Website analysis').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getAllByText('Not charged').length).toBeGreaterThan(0));
    const url = String(fetchMock.mock.calls.at(-1)![0]);
    expect(url).toContain('/workspaces/w1/billing/credits/history?limit=25&cursor=c1');
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('says when Support changed the credits, and why', () => {
    wrap(
      <CreditsSection
        initialBalance={balance()}
        initialHistory={{
          data: [
            entry(1, { action: 'ADJUSTMENT_ADDED', credits: 500, note: 'Sorry for the outage' }),
            entry(2, { action: 'ADJUSTMENT_REMOVED', credits: 40, note: 'Added twice' }),
          ],
          nextCursor: null,
        }}
      />,
    );
    expect(screen.getAllByText('Added by Support').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Sorry for the outage').length).toBeGreaterThan(0);
    expect(screen.getAllByText('+500').length).toBeGreaterThan(0);
    expect(screen.getAllByText('−40').length).toBeGreaterThan(0);
  });

  it('shows the empty state before any credit is used', () => {
    wrap(
      <CreditsSection initialBalance={balance()} initialHistory={{ data: [], nextCursor: null }} />,
    );
    expect(screen.getByText('No credits used yet')).toBeTruthy();
  });

  it('shows the action the page gives it', () => {
    wrap(
      <CreditsSection
        initialBalance={balance()}
        initialHistory={{ data: [], nextCursor: null }}
        action={<button type="button">Buy credits</button>}
      />,
    );
    expect(screen.getByRole('button', { name: 'Buy credits' })).toBeTruthy();
  });
});

describe('CreditsBanner (BIL-03 AC4, in-app)', () => {
  it('warns the Owner at 80% used and can be dismissed for the session', async () => {
    fetchMock.mockImplementation(() =>
      json(balance({ available: 30, usedPercent: 80, level: 'low' })),
    );
    wrap(<CreditsBanner />);
    expect(await screen.findByText(/80% of your credits are used \(30 left\)/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss credits warning' }));
    expect(screen.queryByText(/80% of your credits/)).toBeNull();
    expect(window.sessionStorage.getItem('lga.credits-low-dismissed:w1')).toBe('1');
  });

  it('does not show the low warning to Admins or Members', async () => {
    fetchMock.mockImplementation(() =>
      json(balance({ available: 30, usedPercent: 80, level: 'low' })),
    );
    wrap(<CreditsBanner />, ADMIN);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('tells Owners and Admins when credits run out, not dismissible, essentials keep working', async () => {
    for (const perms of [OWNER, ADMIN]) {
      fetchMock.mockImplementation(() =>
        json(balance({ available: 0, usedPercent: 100, level: 'empty' })),
      );
      wrap(<CreditsBanner />, perms);
      expect(await screen.findByText(/You're out of credits/)).toBeTruthy();
      expect(
        screen.getByText(/replies, classification, unsubscribes and bounces keep working/),
      ).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Dismiss credits warning' })).toBeNull();
      cleanup();
    }
  });

  it('stays hidden for Members even when credits run out, and when credits are fine', async () => {
    fetchMock.mockImplementation(() =>
      json(balance({ available: 0, usedPercent: 100, level: 'empty' })),
    );
    wrap(<CreditsBanner />, MEMBER);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByRole('status')).toBeNull();
    cleanup();
    fetchMock.mockImplementation(() => json(balance()));
    wrap(<CreditsBanner />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByRole('status')).toBeNull();
  });
});

it('hydrates with the balance the server rendered, then shows a newer one from the cache', async () => {
  const section = (client?: QueryClient) =>
    page(
      <CreditsSection initialBalance={balance()} initialHistory={{ data: [], nextCursor: null }} />,
      OWNER,
      client,
    );
  const container = document.createElement('div');
  document.body.append(container);
  container.innerHTML = renderToString(section());
  // The banner in the shell was faster, and credits were added in between.
  const client = newClient();
  client.setQueryData(['ws', 'w1', 'credits'], balance({ available: 2150, granted: 2150 }));
  const onRecoverableError = vi.fn();
  const root = await act(() =>
    Promise.resolve(hydrateRoot(container, section(client), { onRecoverableError })),
  );
  expect(onRecoverableError).not.toHaveBeenCalled();
  expect(container.textContent).toContain('2,150');
  await act(() => Promise.resolve(root.unmount()));
  container.remove();
});
