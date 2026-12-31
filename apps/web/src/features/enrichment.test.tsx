// @vitest-environment jsdom
// PRD ENR-01 to ENR-04 basic (P2.6, ADR-0050): request summaries, credit confirmation before
// verification and homepage facts, actions per role, the "Connect Hunter" and out-of-credits
// refusals, email status badges with plain hints, and the homepage facts card states. ADR-0055:
// Find email and Enrich on our Hunter key ask first, with the most they can cost in credits.
import type { CompanyFacts, DataSourceInfo, MembershipSummary } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmailStatusBadge } from '@/components/data';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { EnrichmentButton, resultSummary } from './enrichment';
import { HomepageFactsCard } from './homepage-facts';

vi.setConfig({ testTimeout: 30_000 });
const push = vi.fn();
const refresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh }),
  usePathname: () => '/acme/contacts',
  useSearchParams: () => new URLSearchParams(),
}));
const toastSuccess = vi.fn();
const toastInfo = vi.fn();
const toastError = vi.fn();
vi.mock('sonner', () => ({
  toast: {
    success: (m: string) => toastSuccess(m),
    info: (m: string) => toastInfo(m),
    error: (m: string, o?: unknown) => toastError(m, o),
  },
}));

const fetchMock = vi.fn<typeof fetch>();
// Which key Find email and Enrich use; answered outside `fetchMock` (ADR-0055).
const BYOK_SOURCE: DataSourceInfo = {
  source: 'BYOK',
  provider: 'hunter',
  providerName: 'Hunter',
  status: 'ACTIVE',
  creditsPerContact: 0,
  creditsPerCompany: 0,
};
let dataSource: DataSourceInfo = BYOK_SOURCE;
beforeEach(() => {
  dataSource = BYOK_SOURCE;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).endsWith('/integrations/data-source')
      ? Promise.resolve(
          new Response(JSON.stringify(dataSource), {
            headers: { 'content-type': 'application/json' },
          }),
        )
      : fetchMock(input, init),
  );
  fetchMock.mockReset();
  push.mockReset();
  refresh.mockReset();
  toastSuccess.mockReset();
  toastInfo.mockReset();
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

const MEMBER = ['contacts.edit', 'contacts.verify', 'contacts.enrich'];
const READ_ONLY = ['analytics.view'];
const ID = '00000000-0000-7000-8000-000000000001';

function wrap(ui: ReactNode, permissions: string[] = MEMBER) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: 'MEMBER',
    permissions: permissions as MembershipSummary['permissions'],
    workspace: { id: 'w1', name: 'Acme', slug: 'acme', status: 'TRIALING', planKey: 'trial' },
  };
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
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

describe('request summaries', () => {
  it('says what was queued, what was free and why others were skipped', () => {
    expect(
      resultSummary('verify', {
        queued: 24,
        alreadyFresh: 3,
        skipped: [
          { id: 'a', reason: 'NO_EMAIL' },
          { id: 'b', reason: 'NO_EMAIL' },
          { id: 'c', reason: 'SUPPRESSED' },
        ],
      }),
    ).toBe(
      'Verifying 24 emails. 3 emails checked in the last 60 days: no charge. Skipped 3 (2 no email address, 1 on the suppression list).',
    );
    expect(resultSummary('research', { queued: 0, alreadyFresh: 1, skipped: [] })).toBe(
      '1 company already have recent facts: no charge.',
    );
    expect(resultSummary('enrich', { queued: 0, alreadyFresh: 0, skipped: [] })).toBe(
      'Nothing to do.',
    );
  });
});

describe('EnrichmentButton', () => {
  it('asks before spending credits, with the most it can cost, then queues', async () => {
    fetchMock.mockImplementation(() => reply({ queued: 2, alreadyFresh: 0, skipped: [] }));
    wrap(<EnrichmentButton kind="verify" ids={[ID, ID]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Verify emails' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Uses up to 2 credits \(1 per email\)/)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Verify' }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Verifying 2 emails.'));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('/api/v1/workspaces/w1/verifications');
    expect(JSON.parse(String(init!.body))).toEqual({ contactIds: [ID, ID] });
    expect((init!.headers as Record<string, string>)['idempotency-key']).toBeTruthy();
  });

  it('runs free actions at once and links to Channels when Hunter is not connected', async () => {
    fetchMock.mockImplementation(() =>
      reply(
        {
          type: 'about:blank',
          title: 'Unprocessable',
          status: 422,
          code: 'UNPROCESSABLE',
          detail: 'Connect your Hunter key on the Channels page to find emails.',
          reason: 'NO_DATA_PROVIDER',
        },
        422,
      ),
    );
    wrap(<EnrichmentButton kind="find-email" ids={[ID]} />);
    const find = screen.getByRole('button', { name: 'Find emails' }) as HTMLButtonElement;
    await waitFor(() => expect(find.disabled).toBe(false));
    fireEvent.click(find);
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    const [message, options] = toastError.mock.calls[0]! as [
      string,
      { action: { label: string; onClick: () => void } },
    ];
    expect(message).toMatch(/Connect your Hunter key/);
    expect(options.action.label).toBe('Open Channels');
    options.action.onClick();
    expect(push).toHaveBeenCalledWith('/acme/integrations');
  });

  it('asks before Find emails and Enrich on our Hunter key, naming the credits (ADR-0055)', async () => {
    dataSource = {
      ...BYOK_SOURCE,
      source: 'PLATFORM',
      status: null,
      creditsPerContact: 1,
      creditsPerCompany: 1,
    };
    fetchMock.mockImplementation(() => reply({ queued: 3, alreadyFresh: 0, skipped: [] }));
    wrap(
      <>
        <EnrichmentButton kind="find-email" ids={[ID, ID, ID]} />
        <EnrichmentButton kind="enrich" ids={[ID]} />
      </>,
    );
    // Disabled until it is known whose key is used.
    const find = screen.getByRole('button', { name: 'Find emails' }) as HTMLButtonElement;
    expect(find.disabled).toBe(true);
    await waitFor(() => expect(find.disabled).toBe(false));
    fireEvent.click(find);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Find emails for 3 contacts?')).toBeTruthy();
    expect(
      within(dialog).getByText(/Uses our Hunter account: up to 3 credits, 1 per email found/),
    ).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Find emails' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(String(fetchMock.mock.calls[0]![0])).toBe('/api/v1/workspaces/w1/contacts/enrich');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Enrich' }));
    const enrich = await screen.findByRole('dialog');
    expect(within(enrich).getByText(/1 per company whose details get filled in/)).toBeTruthy();
  });

  it('links to credits when the balance cannot pay', async () => {
    fetchMock.mockImplementation(() =>
      reply(
        {
          type: 'about:blank',
          title: 'Payment required',
          status: 402,
          code: 'CREDITS_INSUFFICIENT',
          detail: 'Finding homepage facts uses 2 credits per company and not enough are available.',
        },
        402,
      ),
    );
    wrap(<EnrichmentButton kind="research" ids={[ID]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Find homepage facts' }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Find facts' }),
    );
    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect((toastError.mock.calls[0]![1] as { action: { label: string } }).action.label).toBe(
      'View credits',
    );
  });

  it('is hidden for Read-only members', () => {
    wrap(
      <>
        <EnrichmentButton kind="verify" ids={[ID]} />
        <EnrichmentButton kind="research" ids={[ID]} />
      </>,
      READ_ONLY,
    );
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('EmailStatusBadge (ENR-02 AC2)', () => {
  it('names every status in plain words, with a hint', () => {
    wrap(<EmailStatusBadge status="CATCH_ALL" showHint />);
    expect(screen.getByText('Catch-all')).toBeTruthy();
    expect(screen.getByText(/accepts every address/)).toBeTruthy();
    cleanup();
    wrap(<EmailStatusBadge status="NOT_FOUND" />);
    expect(screen.getByText('No email found')).toBeTruthy();
    cleanup();
    wrap(<EmailStatusBadge status="ROLE" pending />);
    expect(screen.getByText('Verifying…')).toBeTruthy();
  });
});

const facts = (over: Partial<CompanyFacts> = {}): CompanyFacts => ({
  facts: [],
  outcome: null,
  researchedAt: null,
  pending: false,
  ...over,
});

describe('HomepageFactsCard (ENR-04 basic)', () => {
  it('shows each fact with its source link, and removes one', async () => {
    const fact = {
      id: '00000000-0000-7000-8000-0000000000f1',
      type: 'PRODUCT_LAUNCH' as const,
      statement: 'Northwind launched Pulse for retail chains.',
      sourceUrl: 'https://northwind-analytics.example/',
      sourceTitle: 'Northwind Analytics',
      retrievedAt: '2026-12-04T10:00:00.000Z',
      expiresAt: '2027-03-04T10:00:00.000Z',
      manual: false,
    };
    fetchMock.mockImplementation(() => reply(facts()));
    wrap(<HomepageFactsCard companyId={ID} initial={facts({ facts: [fact], outcome: 'FOUND' })} />);
    const link = screen.getByRole('link', { name: /Northwind Analytics/ });
    expect(link.getAttribute('href')).toBe('https://northwind-analytics.example/');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(screen.getByText('Product launch')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Remove fact/ }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]![1]!.method).toBe('DELETE');
    expect(await screen.findByText(/No facts yet/)).toBeTruthy();
  });

  it('explains pending, nothing-found and unreadable outcomes', () => {
    wrap(<HomepageFactsCard companyId={ID} initial={facts({ pending: true })} />);
    expect(screen.getByRole('status').textContent).toMatch(/Reading the home page/);
    cleanup();
    wrap(<HomepageFactsCard companyId={ID} initial={facts({ outcome: 'NONE' })} />);
    expect(screen.getByText(/Nothing specific was found/)).toBeTruthy();
    cleanup();
    wrap(<HomepageFactsCard companyId={ID} initial={facts({ outcome: 'UNREACHABLE' })} />);
    expect(screen.getByText(/could not be read/)).toBeTruthy();
  });

  it('adding a fact needs a web address as its source', async () => {
    wrap(<HomepageFactsCard companyId={ID} initial={facts()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add fact' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Fact'), {
      target: { value: 'Named a top workplace.' },
    });
    fireEvent.change(within(dialog).getByLabelText('Source link'), {
      target: { value: 'javascript:alert(1)' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add fact' }));
    expect(await within(dialog).findByText(/Enter the web address/)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Read-only members see facts but no actions', () => {
    wrap(<HomepageFactsCard companyId={ID} initial={facts()} />, READ_ONLY);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
