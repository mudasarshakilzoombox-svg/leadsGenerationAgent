// @vitest-environment jsdom
// PRD §8.3, §9.1 (P5.3, ADR-0070): which limit, how to get more, who is asked, and the meters.
import type { MembershipSummary } from '@lga/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emailLimitText } from '@/features/campaign-controls';
import { ApiError } from '@/lib/api/errors';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { Meter } from './data';
import { ContactsLimitNotice, limitOfError, LimitReachedPanel } from './limits';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/contacts',
}));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function show(
  node: ReactNode,
  over: { roleKey?: MembershipSummary['roleKey']; planKey?: string } = {},
) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: over.roleKey ?? 'OWNER',
    permissions: [],
    workspace: {
      id: 'w1',
      name: 'Acme',
      slug: 'acme',
      status: 'ACTIVE',
      planKey: over.planKey ?? 'starter',
    },
  };
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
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
        {node}
      </WorkspaceProvider>
    </QueryClientProvider>,
  );
}

describe('LimitReachedPanel', () => {
  it('offers the Owner of a paid plan one more seat, and a trial the plans', () => {
    show(<LimitReachedPanel limit={{ key: 'seats', used: 2, limit: 2 }} />);
    expect(screen.getByText('Seat limit reached (2 of 2)')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Add a seat' }).getAttribute('href')).toBe(
      '/acme/billing#plans',
    );
    expect(screen.getByRole('link', { name: 'Manage members' })).toBeTruthy();
    cleanup();
    show(<LimitReachedPanel limit={{ key: 'seats', used: 2, limit: 2 }} />, { planKey: 'trial' });
    expect(screen.getByRole('link', { name: 'See plans' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Add a seat' })).toBeNull();
  });

  it('sends everyone else to the Owner, with what they can do themselves', () => {
    show(<LimitReachedPanel limit={{ key: 'contactsStored', used: 10_000, limit: 10_000 }} />, {
      roleKey: 'MEMBER',
    });
    expect(screen.getByText(/10,000 of 10,000/)).toBeTruthy();
    expect(screen.getByText(/Ask your workspace Owner.*delete contacts/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'See plans' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Manage contacts' })).toBeTruthy();
  });

  it('reads the limit of a refused request only', () => {
    const error = (code: string, limit: unknown) =>
      new ApiError(402, code, 'T', [], undefined, undefined, { limit });
    const limit = { key: 'mailboxes', used: 3, limit: 3 };
    expect(limitOfError(error('QUOTA_EXCEEDED', limit))).toEqual(limit);
    expect(limitOfError(error('CREDITS_INSUFFICIENT', limit))).toBeNull();
    expect(limitOfError(error('QUOTA_EXCEEDED', { used: 3 }))).toBeNull();
    expect(limitOfError(new Error('x'))).toBeNull();
  });
});

describe('ContactsLimitNotice', () => {
  const billing = (used: number, limit: number | null) => {
    const meter = { used: 0, limit: null };
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            plan: {
              key: 'starter',
              name: 'Starter',
              priceMonthlyCents: 4900,
              status: 'ACTIVE',
              trialEndsAt: null,
            },
            subscription: null,
            usage: {
              seats: meter,
              mailboxes: meter,
              businessProfiles: meter,
              activeCampaigns: meter,
              contacts: { used, limit },
              emails: { ...meter, period: '2026-12' },
              credits: { remaining: 0, monthlyIncluded: 0 },
            },
            catalog: [],
            packs: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
  };

  it('says it from 90%, and shows the panel at the limit', async () => {
    billing(900, 1000);
    show(<ContactsLimitNotice />);
    expect(await screen.findByText(/900 of 1,000 contacts stored/)).toBeTruthy();
    cleanup();
    billing(1000, 1000);
    show(<ContactsLimitNotice onManagePage />);
    expect(await screen.findByText(/Stored contacts limit reached/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Manage contacts' })).toBeNull();
  });

  it('stays quiet below 90% and without a limit', async () => {
    for (const [used, limit] of [
      [899, 1000],
      [5_000_000, null],
    ] as const) {
      billing(used, limit);
      fetchMock.mockClear();
      const { container } = show(<ContactsLimitNotice />);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      expect(container.textContent).toBe('');
      cleanup();
    }
  });
});

describe('Meter', () => {
  it('says the state in words, with its own warning level', () => {
    render(<Meter label="A" used={79} limit={100} />);
    expect(screen.queryByText('Almost used up')).toBeNull();
    cleanup();
    render(<Meter label="A" used={80} limit={100} />);
    expect(screen.getByText('Almost used up')).toBeTruthy();
    cleanup();
    render(<Meter label="A" used={89} limit={100} warnPercent={90} />);
    expect(screen.queryByText('Almost used up')).toBeNull();
    cleanup();
    render(<Meter label="A" used={100} limit={100} />);
    expect(screen.getByText('All used')).toBeTruthy();
    cleanup();
    render(<Meter label="A" used={101} limit={100} />);
    expect(screen.getByText(/Over the limit/)).toBeTruthy();
    cleanup();
    render(<Meter label="A" used={5} limit={null} />);
    expect(screen.getByText(/Unlimited/)).toBeTruthy();
  });
});

describe('emailLimitText', () => {
  it('names the first day of the next UTC month, also over a new year', () => {
    expect(emailLimitText('starter', new Date('2026-12-31T23:30:00Z'))).toContain('1 January 2027');
    expect(emailLimitText('trial')).toContain('when a plan is chosen');
  });
});
