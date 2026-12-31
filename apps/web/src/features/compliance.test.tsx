// @vitest-environment jsdom
// PRD CMP-01, CMP-02 (P2.7, ADR-0051): the suppression list (states, add, protected entries,
// remove), the country policy (attestations, a country change with its attestation) and the
// permission state for roles without compliance.manage.
import {
  ATTESTATION_TEXTS,
  type CountryPolicyView,
  type MembershipSummary,
  type SuppressionItem,
} from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { ComplianceView } from './compliance';

vi.setConfig({ testTimeout: 30_000 });
let tab = 'suppressions';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/settings/compliance',
  useSearchParams: () => new URLSearchParams(`tab=${tab}`),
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
  tab = 'suppressions';
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const reply = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
    }),
  );

function wrap(ui: ReactNode, permissions: string[] = ['compliance.manage']) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: permissions.includes('compliance.manage') ? 'ADMIN' : 'MEMBER',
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

const item = (over: Partial<SuppressionItem>): SuppressionItem => ({
  id: '00000000-0000-7000-8000-000000000001',
  kind: 'EMAIL',
  email: 'pat@example.com',
  domain: null,
  hashedOnly: false,
  reason: 'MANUAL',
  protected: false,
  note: null,
  sourceType: 'manual',
  createdAt: '2026-12-04T10:00:00.000Z',
  ...over,
});

describe('Suppression list (CMP-01)', () => {
  it('shows the permission state to roles without compliance.manage, with no request', () => {
    wrap(<ComplianceView />, ['contacts.edit']);
    expect(screen.getByText(/have access to compliance settings/)).toBeTruthy();
    // Only who can help is asked for (the panel names the admins).
    expect(fetchMock.mock.calls.filter(([url]) => !String(url).endsWith('/members'))).toEqual([]);
  });

  it('shows the empty state with add and upload actions', async () => {
    fetchMock.mockImplementation(() => reply({ data: [], nextCursor: null }));
    wrap(<ComplianceView />);
    expect(await screen.findByText('No suppressed addresses or domains yet')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add an entry' })).toBeTruthy();
  });

  it('lists entries; protected ones cannot be removed, others ask for confirmation', async () => {
    fetchMock.mockImplementation((url, init) => {
      if (init?.method === 'DELETE') return reply(null, 204);
      return reply({
        data: [
          item({}),
          item({
            id: '00000000-0000-7000-8000-000000000002',
            email: null,
            hashedOnly: true,
            reason: 'ERASURE_REQUEST',
            protected: true,
            sourceType: 'dsar',
          }),
        ],
        nextCursor: null,
      });
    });
    wrap(<ComplianceView />);
    const table = await screen.findByRole('table', { name: 'Suppression list' });
    expect(within(table).getByText('pat@example.com')).toBeTruthy();
    expect(within(table).getByText('Hidden address (erased)')).toBeTruthy();
    const locked = within(table).getByRole('button', { name: /Remove entry \(not allowed\)/ });
    fireEvent.click(locked);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(within(table).getByRole('button', { name: 'Remove pat@example.com' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    const del = fetchMock.mock.calls.find(([, i]) => i?.method === 'DELETE')!;
    expect(String(del[0])).toContain('/suppressions/00000000-0000-7000-8000-000000000001');
  });

  it('adds a domain after checking it in the browser', async () => {
    fetchMock.mockImplementation((_url, init) =>
      init?.method === 'POST'
        ? reply(
            {
              suppression: item({ kind: 'DOMAIN', email: null, domain: 'rival.example' }),
              alreadySuppressed: false,
            },
            201,
          )
        : reply({ data: [], nextCursor: null }),
    );
    wrap(<ComplianceView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add an entry' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Domain' }));
    const input = within(dialog).getByLabelText('Domain');
    fireEvent.change(input, { target: { value: 'not a domain' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Suppress' }));
    expect(await within(dialog).findByText(/Enter a domain/)).toBeTruthy();
    expect(fetchMock.mock.calls.some(([, i]) => i?.method === 'POST')).toBe(false);

    fireEvent.change(input, { target: { value: 'https://www.Rival.example/about' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Suppress' }));
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith('rival.example is now suppressed'),
    );
    const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(JSON.parse(String(post[1]!.body))).toEqual({
      domain: 'rival.example',
      reason: 'MANUAL',
    });
  });
});

const view = (over: Partial<CountryPolicyView> = {}): CountryPolicyView => ({
  version: '2026-12-04.1',
  attestations: { IMPLIED_CONSENT_CA_AU: null, WARNING_COUNTRIES: null },
  countries: [
    {
      code: 'US',
      defaultPolicy: 'ALLOW',
      override: null,
      effectivePolicy: 'ALLOW',
      status: 'ALLOWED',
      reason: 'LAUNCH_MARKET',
      launchMarket: true,
      note: null,
    },
    {
      code: 'DE',
      defaultPolicy: 'BLOCK_WITHOUT_CONSENT',
      override: null,
      effectivePolicy: 'BLOCK_WITHOUT_CONSENT',
      status: 'BLOCKED',
      reason: 'CONSENT_REQUIRED',
      launchMarket: false,
      note: 'Only contacts with consent can be emailed.',
    },
    {
      code: 'UNKNOWN',
      defaultPolicy: 'ALLOW_WITH_WARNING',
      override: null,
      effectivePolicy: 'ALLOW_WITH_WARNING',
      status: 'NEEDS_ATTESTATION',
      reason: 'WARNING_ATTESTATION_MISSING',
      launchMarket: false,
      note: null,
    },
  ],
  ...over,
});

describe('Country policy (CMP-02)', () => {
  beforeEach(() => {
    tab = 'countries';
  });

  it('accepts an attestation only after the checkbox, with the current text version', async () => {
    fetchMock.mockImplementation((_url, init) =>
      init?.method === 'POST'
        ? reply(
            view({
              attestations: {
                IMPLIED_CONSENT_CA_AU: null,
                WARNING_COUNTRIES: {
                  at: '2026-12-04T10:00:00.000Z',
                  byName: 'Avery Admin',
                  textVersion: ATTESTATION_TEXTS.WARNING_COUNTRIES.version,
                  current: true,
                },
              },
            }),
          )
        : reply(view()),
    );
    wrap(<ComplianceView />);
    expect(await screen.findByText(ATTESTATION_TEXTS.WARNING_COUNTRIES.text)).toBeTruthy();
    const card = screen
      .getByText(ATTESTATION_TEXTS.WARNING_COUNTRIES.title)
      .closest('[data-slot="card"]') as HTMLElement;
    const accept = within(card).getByRole('button', { name: 'Accept' });
    expect((accept as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(card).getByRole('checkbox'));
    fireEvent.click(accept);
    expect(await within(card).findByText(/Accepted by Avery Admin/)).toBeTruthy();
    const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(String(post[0])).toContain('/attestations/WARNING_COUNTRIES');
    expect(JSON.parse(String(post[1]!.body))).toEqual({
      accepted: true,
      textVersion: ATTESTATION_TEXTS.WARNING_COUNTRIES.version,
    });
  });

  it('changes one country with its own attestation; unknown countries cannot be changed', async () => {
    fetchMock.mockImplementation(() => reply(view()));
    wrap(<ComplianceView />);
    const table = await screen.findByRole('table', { name: 'Country policy' });
    expect(within(table).getByText('Blocked: needs consent')).toBeTruthy();
    expect(within(table).queryByRole('button', { name: /Unknown country/ })).toBeNull();

    fireEvent.click(within(table).getByRole('button', { name: 'Change the policy for Germany' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Default: Consent only/)).toBeTruthy();
    // The default policy is selected: nothing to save until another one is chosen.
    expect(
      (within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
