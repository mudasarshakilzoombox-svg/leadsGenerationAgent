// @vitest-environment jsdom
// PRD WS-08 (P1.4, ADR-0043): the guided setup's stepper, one-time milestones, and the Owner's
// checklist dismissal.
import type { MembershipSummary, OnboardingState } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GetStarted } from '@/components/get-started';
import { MilestoneCard, PendingMilestone } from '@/components/milestone';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { OnboardingView, visibleStep } from './onboarding';

vi.setConfig({ testTimeout: 30_000 });
const refresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh }),
  usePathname: () => '/acme/onboarding',
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  refresh.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const noContent = () => Promise.resolve(new Response(null, { status: 204 }));

function wrap(ui: ReactNode, roleKey = 'OWNER', permissions: string[] = []) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: roleKey as MembershipSummary['roleKey'],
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
          {ui}
        </WorkspaceProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

const state = (over: Partial<OnboardingState> = {}): OnboardingState => ({
  step: 'website',
  profileId: null,
  activeIcpId: null,
  suggestedName: 'Acme',
  suggestedWebsiteUrl: 'https://acme.example',
  milestones: [],
  ...over,
});
const milestone = { key: 'FIRST_ICP_ACTIVATED' as const, achievedAt: '2026-11-30T12:00:00.000Z' };

describe('guided setup (WS-08)', () => {
  it('maps the derived step onto the four visible steps', () => {
    expect(visibleStep('verify_email', false)).toBe(0);
    expect(visibleStep('website', false)).toBe(0);
    expect(visibleStep('analysis', false)).toBe(1);
    expect(visibleStep('review', false)).toBe(1);
    expect(visibleStep('icps', false)).toBe(2);
    expect(visibleStep('icps', true)).toBe(3);
    expect(visibleStep('done', false)).toBe(4);
  });

  it('starts with the website, prefilled from the workspace', () => {
    wrap(<OnboardingView initial={state()} />, 'OWNER', ['business.edit', 'icp.edit']);
    expect(screen.getByRole('heading', { level: 1, name: 'Set up your agent' })).toBeTruthy();
    expect(screen.getByText('Step 1 of 4: Add your website')).toBeTruthy();
    expect((screen.getByLabelText('Business name') as HTMLInputElement).value).toBe('Acme');
    expect((screen.getByLabelText('Website') as HTMLInputElement).value).toBe(
      'https://acme.example',
    );
    const current = screen.getAllByRole('listitem').find((li) => li.getAttribute('aria-current'));
    expect(current?.textContent).toContain('Add your website');
  });

  it('asks for a confirmed email before the website', () => {
    wrap(<OnboardingView initial={state({ step: 'verify_email' })} />, 'OWNER', [
      'business.edit',
      'icp.edit',
    ]);
    expect(screen.getByText('Confirm your email first')).toBeTruthy();
    expect(screen.queryByLabelText('Website')).toBeNull();
  });

  it('tells read-only members that someone else finishes the setup', () => {
    wrap(<OnboardingView initial={state()} />, 'READ_ONLY', []);
    expect(screen.getByText(/An Owner, Admin or Member finishes it/)).toBeTruthy();
    expect(screen.queryByLabelText('Website')).toBeNull();
  });

  it('celebrates the first active ICP when done', async () => {
    fetchMock.mockImplementation(noContent);
    wrap(
      <OnboardingView
        initial={state({
          step: 'done',
          profileId: '00000000-0000-7000-8000-0000000000b1',
          activeIcpId: '00000000-0000-7000-8000-0000000000f1',
          milestones: [milestone],
        })}
      />,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Your agent is set up' })).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'Your first ICP is live' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Find leads/ }).getAttribute('href')).toBe(
      '/acme/find-leads',
    );
    expect(screen.getByText('All steps done')).toBeTruthy();
  });
});

describe('MilestoneCard (shown once)', () => {
  it('marks itself seen exactly once, and closes', async () => {
    fetchMock.mockImplementation(noContent);
    wrap(<MilestoneCard milestone={milestone} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      '/api/v1/workspaces/w1/milestones/FIRST_ICP_ACTIVATED/seen',
    );
    expect(fetchMock.mock.calls[0]![1]?.method).toBe('POST');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Your first ICP is live')).toBeNull();
  });

  it.each([
    ['FIRST_CAMPAIGN_LAUNCHED', 'Your first campaign is launched', '/acme/campaigns'],
    ['FIRST_MEETING_BOOKED', 'Your first meeting is booked', '/acme/meetings'],
  ] as const)('celebrates %s with a next step (PRD §9.2)', (key, title, next) => {
    fetchMock.mockImplementation(noContent);
    wrap(<MilestoneCard milestone={{ ...milestone, key }} />);
    expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    expect(screen.getByRole('link').getAttribute('href')).toBe(next);
  });

  it('PendingMilestone shows only the milestone it is about', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).endsWith('/onboarding')
        ? Response.json(
            state({ milestones: [milestone, { ...milestone, key: 'FIRST_CAMPAIGN_LAUNCHED' }] }),
          )
        : noContent(),
    );
    wrap(<PendingMilestone milestone="FIRST_CAMPAIGN_LAUNCHED" />);
    expect(await screen.findByText('Your first campaign is launched')).toBeTruthy();
    expect(screen.queryByText('Your first ICP is live')).toBeNull();
  });
});

describe('Get started checklist (WS-08 AC2)', () => {
  const items = [
    { key: 'verify_email', label: 'Verify your email', done: true, href: 'settings' },
    { key: 'analyze_website', label: 'Analyze your website', done: false, href: 'onboarding' },
  ];

  it('deep-links unfinished steps into the guided setup', () => {
    wrap(<GetStarted items={items} />);
    fireEvent.click(screen.getByRole('button', { name: /Get started/ }));
    expect(screen.getByRole('link', { name: /Analyze your website/ }).getAttribute('href')).toBe(
      '/acme/onboarding',
    );
  });

  it('lets only the Owner hide it for everyone', async () => {
    wrap(<GetStarted items={items} />, 'ADMIN', ['business.edit']);
    fireEvent.click(screen.getByRole('button', { name: /Get started/ }));
    expect(screen.queryByRole('button', { name: /Hide this checklist/ })).toBeNull();
    cleanup();

    fetchMock.mockImplementation(noContent);
    wrap(<GetStarted items={items} />, 'OWNER', ['onboarding.dismiss']);
    fireEvent.click(screen.getByRole('button', { name: /Get started/ }));
    fireEvent.click(screen.getByRole('button', { name: /Hide this checklist/ }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Get started/ })).toBeNull());
    expect(String(fetchMock.mock.calls[0]![0])).toBe('/api/v1/workspaces/w1/onboarding/dismiss');
    expect(refresh).toHaveBeenCalled();
  });
});
