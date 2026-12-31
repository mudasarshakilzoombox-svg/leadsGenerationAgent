// @vitest-environment jsdom
// PRD CMP-04 (ADR-0059): the Data requests tab (due badges, removed addresses, the log dialog)
// and the request page (identity step, preview, erasure with confirmation and re-auth, access
// export before completion, permission state).
import type { DsarDetail, DsarItem, MembershipSummary } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { DataRequestsTab } from './dsar-list';
import { DataRequestView } from './dsar';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/settings/compliance',
  useSearchParams: () => new URLSearchParams('tab=requests'),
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

const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY + 3_600_000).toISOString();
const ID = '00000000-0000-7000-8000-000000000001';
const USER = '00000000-0000-7000-8000-0000000000aa';

const item = (over: Partial<DsarItem>): DsarItem => ({
  id: ID,
  type: 'ACCESS',
  status: 'RECEIVED',
  email: 'pat@example.com',
  receivedAt: inDays(-10),
  dueAt: inDays(20),
  completedAt: null,
  rejectedAt: null,
  createdAt: inDays(-10),
  rowVersion: 1,
  ...over,
});

const detail = (over: Partial<DsarDetail>): DsarDetail => ({
  ...item({}),
  identityConfirmedAt: null,
  identityConfirmedBy: null,
  handledBy: null,
  createdBy: { id: USER, name: 'A' },
  rejectionReason: null,
  exportedAt: null,
  notes: null,
  result: {},
  preview: {
    contacts: 1,
    deletedContacts: 0,
    leads: 1,
    listMemberships: 0,
    enrollments: 1,
    liveEnrollments: 1,
    drafts: 1,
    conversations: 0,
    messages: 2,
    meetings: 0,
    verifications: 1,
    suppressed: null,
  },
  ...over,
});

describe('Data requests tab (CMP-04 AC1, AC3)', () => {
  it('shows the due date as a badge, overdue and due soon highlighted, removed addresses', async () => {
    fetchMock.mockImplementation(() =>
      reply({
        data: [
          item({
            id: `${ID.slice(0, -1)}2`,
            dueAt: new Date(Date.now() - 2 * DAY - 3_600_000).toISOString(),
            type: 'ERASURE',
          }),
          item({ id: `${ID.slice(0, -1)}3`, dueAt: inDays(3), status: 'VERIFYING' }),
          item({ id: `${ID.slice(0, -1)}4`, dueAt: inDays(20), status: 'IN_PROGRESS' }),
          item({
            id: `${ID.slice(0, -1)}5`,
            email: null,
            status: 'COMPLETED',
            completedAt: inDays(-1),
          }),
        ],
        nextCursor: null,
      }),
    );
    wrap(<DataRequestsTab />);
    const table = await screen.findByRole('table', { name: 'Data requests' });
    expect(within(table).getByText('Overdue by 2 days').className).toMatch(/red/);
    expect(within(table).getByText('Due in 3 days').className).toMatch(/amber/);
    expect(within(table).getByText('Due in 20 days').className).not.toMatch(/amber|red/);
    expect(within(table).getByText('Address removed')).toBeTruthy();
    expect(within(table).getByText('Waiting for identity')).toBeTruthy();
    expect(within(table).getByText('Identity confirmed')).toBeTruthy();
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/workspaces/w1/dsar-requests?');
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('view=open');
  });

  it('shows the empty state and logs a request with an Idempotency-Key', async () => {
    fetchMock.mockImplementation((url, init) => {
      if (init?.method === 'POST') return reply(detail({ type: 'ERASURE' }), 201);
      return reply({ data: [], nextCursor: null });
    });
    wrap(<DataRequestsTab />);
    fireEvent.click(await screen.findByRole('button', { name: 'Log a request' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByLabelText(/^Erasure/));
    fireEvent.change(within(dialog).getByLabelText('Email address of the person'), {
      target: { value: 'not an email' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Log request' }));
    await waitFor(() =>
      expect(
        within(dialog).getByLabelText('Email address of the person').getAttribute('aria-invalid'),
      ).toBe('true'),
    );
    expect(fetchMock.mock.calls.filter(([, i]) => i?.method === 'POST')).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText('Email address of the person'), {
      target: { value: 'Pat@Example.com' },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Notes/), {
      target: { value: 'By email to privacy@' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Log request' }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Erasure request logged'));
    const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(String(post[0])).toBe('/api/v1/workspaces/w1/dsar-requests');
    expect(JSON.parse(String(post[1]?.body))).toEqual({
      type: 'ERASURE',
      email: 'pat@example.com',
      notes: 'By email to privacy@',
    });
    expect((post[1]?.headers as Record<string, string>)['Idempotency-Key']).toBeTruthy();
  });
});

describe('Data request page (CMP-04 AC2)', () => {
  it('confirms identity only after the check, with If-Match', async () => {
    fetchMock.mockImplementation((url, init) => {
      if (init?.method === 'POST') {
        return reply(
          detail({
            type: 'ERASURE',
            status: 'IN_PROGRESS',
            rowVersion: 2,
            identityConfirmedAt: inDays(0),
          }),
        );
      }
      return reply(detail({ type: 'ERASURE' }));
    });
    wrap(<DataRequestView requestId={ID} />);
    const confirm = await screen.findByRole('button', { name: 'Identity confirmed' });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'Erase this person’s data' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(confirm);
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Identity confirmed'));
    const post = fetchMock.mock.calls.find(([, i]) => i?.method === 'POST')!;
    expect(String(post[0])).toBe(`/api/v1/workspaces/w1/dsar-requests/${ID}/confirm-identity`);
    expect(JSON.parse(String(post[1]?.body))).toEqual({ confirmed: true });
    expect((post[1]?.headers as Record<string, string>)['If-Match']).toBe('W/"1"');
  });

  it('erases after confirmation, asking for the password when the session is not recent', async () => {
    let reauthed = false;
    fetchMock.mockImplementation((url) => {
      const u = String(url);
      if (u.endsWith('/auth/reauthenticate')) {
        reauthed = true;
        return reply({ ok: true });
      }
      if (u.endsWith('/complete')) {
        if (!reauthed) {
          return reply(
            { type: 'about:blank', title: 'Re-auth', status: 403, code: 'REAUTH_REQUIRED' },
            403,
          );
        }
        return reply(
          detail({
            type: 'ERASURE',
            status: 'COMPLETED',
            email: null,
            preview: null,
            completedAt: inDays(0),
            handledBy: { id: USER, name: 'A' },
            result: { contactsDeleted: 1, messagesRedacted: 2 },
            rowVersion: 3,
          }),
        );
      }
      return reply(detail({ type: 'ERASURE', status: 'IN_PROGRESS', rowVersion: 2 }));
    });
    wrap(<DataRequestView requestId={ID} />);
    expect(await screen.findByText('What you hold about this address')).toBeTruthy();
    expect(screen.getByText('Messages')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Erase this person’s data' }));
    const dialog = await screen.findByRole('alertdialog').catch(() => screen.findByRole('dialog'));
    expect(within(dialog).getByText(/cannot be undone/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Erase data' }));

    const password = await screen.findByLabelText('Password');
    fireEvent.change(password, { target: { value: 'correct horse' } });
    fireEvent.click(screen.getByRole('button', { name: /Confirm/ }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('The person’s data was erased'));
    const completes = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/complete'));
    expect(completes).toHaveLength(2);
    const headers = completes[1]![1]?.headers as Record<string, string>;
    expect(headers['If-Match']).toBe('W/"2"');
    expect(headers['Idempotency-Key']).toBeTruthy();
    expect(await screen.findByText('Contacts deleted')).toBeTruthy();
    expect(screen.getByText('Address removed')).toBeTruthy();
  });

  it('access: completes only after the export was downloaded', async () => {
    fetchMock.mockImplementation(() =>
      reply(detail({ type: 'ACCESS', status: 'IN_PROGRESS', rowVersion: 2 })),
    );
    wrap(<DataRequestView requestId={ID} />);
    const done = await screen.findByRole('button', { name: 'Mark completed' });
    expect((done as HTMLButtonElement).disabled).toBe(true);
    expect(
      (screen.getByRole('button', { name: /Download data/ }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('shows the permission state without compliance.manage, with no request', () => {
    wrap(<DataRequestView requestId={ID} />, ['contacts.edit']);
    expect(screen.getByText(/have access to data requests/)).toBeTruthy();
    // Only who can help is asked for (the panel names the admins).
    expect(fetchMock.mock.calls.filter(([url]) => !String(url).endsWith('/members'))).toEqual([]);
  });
});
