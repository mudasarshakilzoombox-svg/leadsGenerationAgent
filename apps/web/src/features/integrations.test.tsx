// @vitest-environment jsdom
// PRD DISC-01 (P2.1, ADR-0044): add, test, replace and revoke BYOK provider keys on Channels.
import type {
  DataSourceInfo,
  Integrations,
  MembershipSummary,
  ProviderConnection,
} from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { IntegrationsView } from './integrations';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/acme/integrations',
  useSearchParams: () => new URLSearchParams(),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const fetchMock = vi.fn<typeof fetch>();
// Which key data-provider actions use (ADR-0055). Answered here, outside `fetchMock`, so the
// refetch after a key change does not count as the call under test.
const NO_SOURCE: DataSourceInfo = {
  source: 'NONE',
  provider: 'hunter',
  providerName: 'Hunter',
  status: null,
  creditsPerContact: 0,
  creditsPerCompany: 0,
};
let dataSource: DataSourceInfo = NO_SOURCE;
beforeEach(() => {
  dataSource = NO_SOURCE;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).endsWith('/integrations/data-source')
      ? json(200, dataSource)
      : fetchMock(input, init),
  );
  fetchMock.mockReset();
  toast.success.mockReset();
  toast.error.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const json = (status: number, body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
    }),
  );
const problem = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  json(status, { type: 'about:blank', title: code, status, code, ...extra });

const ID = '00000000-0000-7000-8000-0000000000c1';
const connection = (over: Partial<ProviderConnection> = {}): ProviderConnection => ({
  id: ID,
  provider: 'hunter',
  category: 'DATA',
  status: 'ACTIVE',
  secretHint: 'abcd',
  lastUsedAt: null,
  lastTestedAt: '2026-12-01T10:00:00.000Z',
  lastErrorAt: null,
  lastErrorCode: null,
  lastErrorMessage: null,
  isDefault: true,
  createdAt: '2026-12-01T10:00:00.000Z',
  ...over,
});
const HUNTER = {
  key: 'hunter' as const,
  name: 'Hunter',
  category: 'DATA' as const,
  description: 'Find and enrich business email addresses from a company domain.',
  docsUrl: 'https://hunter.io/api-keys',
  keyLabel: 'Hunter API key',
};
const data = (over: Partial<Integrations> = {}): Integrations => ({
  providers: [],
  catalog: [HUNTER],
  mailboxes: [],
  calendars: [],
  domains: [],
  ...over,
});

const MBX = {
  mailboxes: { items: [], usage: { used: 0, limit: 1 } },
  domains: { items: [] },
  oauth: { items: [] },
};

function wrap(ui: ReactNode, permissions = ['integrations.manage']) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: permissions.includes('integrations.manage') ? 'ADMIN' : 'MEMBER',
    permissions,
    workspace: { id: 'w1', name: 'Acme', slug: 'acme', status: 'TRIALING', planKey: 'growth' },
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

function lastCall() {
  const [url, init] = fetchMock.mock.calls.at(-1)!;
  return {
    url: String(url),
    method: init?.method,
    headers: init?.headers as Record<string, string>,
    body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
  };
}

function openActions() {
  const trigger = screen.getByRole('button', { name: 'Actions for Hunter' });
  fireEvent.keyDown(trigger, { key: 'Enter' });
}

describe('Data providers (DISC-01)', () => {
  it('adds a key: tested by the API, sent once, then shown only as its last 4 characters', async () => {
    wrap(<IntegrationsView data={data()} mailboxData={MBX} />);
    expect(screen.getByText(/^No provider connected\./)).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /Add provider/ })[0]!);
    const dialog = await screen.findByRole('dialog');
    const keyInput = within(dialog).getByLabelText('Hunter API key') as HTMLInputElement;
    expect(keyInput.type).toBe('password');
    fireEvent.change(keyInput, { target: { value: 'fake_ok_secret_9876wxyz' } });
    fetchMock.mockImplementationOnce(() =>
      json(201, connection({ secretHint: 'wxyz', lastTestedAt: new Date().toISOString() })),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Test and connect' }));

    await waitFor(() => expect(screen.getByText(/key •••• wxyz/)).toBeTruthy());
    const call = lastCall();
    expect(call.url).toBe('/api/v1/workspaces/w1/integrations');
    expect(call.method).toBe('POST');
    expect(call.body).toEqual({ provider: 'hunter', apiKey: 'fake_ok_secret_9876wxyz' });
    expect(call.headers['Idempotency-Key']).toMatch(/^[a-f0-9]{32}$/);
    expect(document.body.textContent).not.toContain('fake_ok_secret_9876wxyz');
    expect(toast.success).toHaveBeenCalled();
  });

  it('is optional: without a key it says our Hunter account is used, paid in credits (ADR-0055)', async () => {
    dataSource = { ...NO_SOURCE, source: 'PLATFORM', creditsPerContact: 1, creditsPerCompany: 1 };
    wrap(<IntegrationsView data={data()} mailboxData={MBX} />);
    expect(screen.getByText(/Optional\. Connect your own Hunter or Apollo key/)).toBeTruthy();
    expect(await screen.findByText('Using our Hunter account')).toBeTruthy();
    expect(screen.getByText(/1 credit per contact found/)).toBeTruthy();
    expect(screen.queryByText(/No provider connected/)).toBeNull();
  });

  it("shows the provider's rejection on the key field", async () => {
    wrap(<IntegrationsView data={data()} mailboxData={MBX} />);
    fireEvent.click(screen.getAllByRole('button', { name: /Add provider/ })[0]!);
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Hunter API key'), {
      target: { value: 'fake_invalid_123456' },
    });
    fetchMock.mockImplementationOnce(() =>
      problem(422, 'UNPROCESSABLE', {
        detail: 'Hunter rejected this key.',
        errors: [
          {
            pointer: '/apiKey',
            code: 'rejected',
            message: 'No user found for the API key supplied',
          },
        ],
      }),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Test and connect' }));
    expect(await within(dialog).findByText('No user found for the API key supplied')).toBeTruthy();
  });

  it('validates the key before sending it', async () => {
    wrap(<IntegrationsView data={data()} mailboxData={MBX} />);
    fireEvent.click(screen.getAllByRole('button', { name: /Add provider/ })[0]!);
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Hunter API key'), {
      target: { value: 'has spaces in it' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Test and connect' }));
    expect(
      await within(dialog).findByText('An API key has no spaces or special characters.'),
    ).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows an Error row with the provider's message and a fix link (AC2)", async () => {
    wrap(
      <IntegrationsView
        data={data({
          providers: [
            connection({
              status: 'ERROR',
              lastErrorCode: 'PROVIDER_AUTH',
              lastErrorMessage: 'No user found for the API key supplied',
            }),
          ],
        })}
        mailboxData={MBX}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Hunter rejected the key.');
    expect(alert.textContent).toContain('No user found for the API key supplied');
    fireEvent.click(within(alert).getByRole('button', { name: 'Replace key' }));
    const dialog = await screen.findByRole('dialog', { name: 'Replace Hunter key' });

    // Replacing needs a recent password: the API answers REAUTH_REQUIRED and the dialog asks.
    fireEvent.change(within(dialog).getByLabelText('New API key'), {
      target: { value: 'fake_ok_new_key_1111' },
    });
    fetchMock.mockImplementationOnce(() => problem(403, 'REAUTH_REQUIRED'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Test and replace' }));
    expect(await screen.findByText('Confirm your password')).toBeTruthy();
    const call = lastCall();
    expect(call.url).toBe(`/api/v1/workspaces/w1/integrations/${ID}/credentials`);
    expect(call.method).toBe('PUT');
    expect(call.headers['Idempotency-Key']).toBeTruthy();
  });

  it('tests a connection from the row menu', async () => {
    wrap(<IntegrationsView data={data({ providers: [connection()] })} mailboxData={MBX} />);
    openActions();
    fetchMock.mockImplementationOnce(() =>
      json(200, {
        ok: true,
        outcome: 'OK',
        message: 'Connected to Hunter (Free plan).',
        connection: connection(),
      }),
    );
    fireEvent.click(await screen.findByRole('menuitem', { name: /Test connection/ }));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Connected to Hunter (Free plan).'),
    );
    expect(lastCall().url).toBe(`/api/v1/workspaces/w1/integrations/${ID}/test`);
  });

  it('revokes after a confirmation that names the consequence', async () => {
    wrap(<IntegrationsView data={data({ providers: [connection()] })} mailboxData={MBX} />);
    openActions();
    fireEvent.click(await screen.findByRole('menuitem', { name: /Revoke/ }));
    const confirm = await screen.findByRole('dialog', { name: 'Revoke Hunter key?' });
    expect(confirm.textContent).toContain('cannot be recovered');
    fetchMock.mockImplementationOnce(() => Promise.resolve(new Response(null, { status: 204 })));
    fireEvent.click(within(confirm).getByRole('button', { name: 'Revoke key' }));
    await waitFor(() => expect(screen.getByText(/^No provider connected\./)).toBeTruthy());
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      `/api/v1/workspaces/w1/integrations/${ID}/revoke`,
    );
  });

  it('marks the default data provider when there are several (ADR-0056)', async () => {
    const APOLLO_ID = '00000000-0000-7000-8000-0000000000c2';
    const apollo = connection({ id: APOLLO_ID, provider: 'apollo', isDefault: false });
    const APOLLO = {
      ...HUNTER,
      key: 'apollo' as const,
      name: 'Apollo',
      keyLabel: 'Apollo API key',
    };
    wrap(
      <IntegrationsView
        data={data({ providers: [connection(), apollo], catalog: [HUNTER, APOLLO] })}
        mailboxData={MBX}
      />,
    );
    const list = screen.getByRole('list', { name: 'Connected data providers' });
    expect(within(list).getAllByText('Default')).toHaveLength(1);
    // The default has nothing to make default.
    openActions();
    await screen.findByRole('menuitem', { name: /Test connection/ });
    expect(screen.queryByRole('menuitem', { name: /Make default/ })).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });

    fetchMock.mockImplementation((url) =>
      String(url).endsWith('/default')
        ? json(200, { ...apollo, isDefault: true })
        : json(
            200,
            data({
              providers: [connection({ isDefault: false }), { ...apollo, isDefault: true }],
              catalog: [HUNTER, APOLLO],
            }),
          ),
    );
    fireEvent.keyDown(screen.getByRole('button', { name: 'Actions for Apollo' }), {
      key: 'Enter',
    });
    fireEvent.click(await screen.findByRole('menuitem', { name: /Make default/ }));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Apollo is now the default data provider.'),
    );
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      `/api/v1/workspaces/w1/integrations/${APOLLO_ID}/default`,
    );
    expect(fetchMock.mock.calls[0]![1]?.method).toBe('POST');
  });

  it('shows no Default badge with a single key', () => {
    wrap(<IntegrationsView data={data({ providers: [connection()] })} mailboxData={MBX} />);
    expect(screen.queryByText('Default')).toBeNull();
  });

  it('is read-only for Members and Read-only users', () => {
    wrap(
      <IntegrationsView
        data={data({
          providers: [connection({ status: 'ERROR', lastErrorMessage: 'Key expired' })],
        })}
        mailboxData={MBX}
      />,
      ['analytics.view'],
    );
    expect(screen.queryByRole('button', { name: 'Actions for Hunter' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Add provider/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Replace key' })).toBeNull();
    expect(screen.getByText(/Only Owners and Admins can connect/)).toBeTruthy();
    expect(screen.getByText(/Key expired/)).toBeTruthy();
  });

  it('shows Add provider as coming soon where no provider can be connected yet', () => {
    wrap(<IntegrationsView data={data({ catalog: [] })} mailboxData={MBX} />);
    const add = screen.getAllByRole('button', { name: /Add provider/ })[0]!;
    expect(add.getAttribute('aria-disabled')).toBe('true');
  });
});
