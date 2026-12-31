// @vitest-environment jsdom
// PRD DISC-05, DISC-06, CMP-03 (P2.5, ADR-0049): grid selection and bulk actions per role, the
// filter chips, manual add with a required lawful basis, edit with If-Match, the data sources panel.
import type { ContactDetail, ContactItem, MembershipSummary } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { ContactDetailView } from './records/contact-detail';
import { ContactsView } from './records/contacts';
import { activeFilterCount, FilterBar, filterParams } from './records/filters';
import { AddContactButton } from './records/add-buttons';
import { bulkToast } from './records/use-bulk';
import { EditContactDialog } from './records/edit-contact';

vi.setConfig({ testTimeout: 30_000 });
const push = vi.fn();
const refresh = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh }),
  usePathname: () => '/acme/contacts',
  useSearchParams: () => new URLSearchParams(),
}));
const toastSuccess = vi.fn();
const toastWarning = vi.fn();
const toastError = vi.fn();
vi.mock('sonner', () => ({
  toast: {
    success: (m: string) => toastSuccess(m),
    warning: (m: string) => toastWarning(m),
    error: (m: string) => toastError(m),
  },
}));

const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  // The contact meter asks by itself: unanswered here, so it takes no other answer (limits.test.tsx).
  vi.stubGlobal('fetch', ((url, init) =>
    String(url).endsWith('/billing')
      ? new Promise<Response>(() => undefined)
      : fetchMock(url, init)) as typeof fetch);
  fetchMock.mockReset();
  push.mockReset();
  refresh.mockReset();
  toastSuccess.mockReset();
  toastWarning.mockReset();
  toastError.mockReset();
  window.localStorage.clear();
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

const OWNER = ['contacts.edit', 'contacts.delete', 'contacts.export', 'billing.manage'];
const MEMBER = ['contacts.edit'];
const READ_ONLY = ['analytics.view'];

function wrap(ui: ReactNode, permissions: string[] = OWNER) {
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: permissions.includes('billing.manage') ? 'OWNER' : 'MEMBER',
    permissions: permissions as MembershipSummary['permissions'],
    workspace: { id: 'w1', name: 'Acme', slug: 'acme', status: 'TRIALING', planKey: 'trial' },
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

const ID1 = '00000000-0000-7000-8000-000000000001';
const ID2 = '00000000-0000-7000-8000-000000000002';
const contact = (id: string, fullName: string): ContactItem => ({
  id,
  fullName,
  title: 'Head of Support',
  seniority: 'HEAD',
  email: `${fullName.split(' ')[0]!.toLowerCase()}@brightdesk.io`,
  emailStatus: 'UNVERIFIED',
  emailVerifiedAt: null,
  verificationPending: false,
  emailSearchPending: false,
  country: 'DE',
  countryPolicy: { policy: 'BLOCK_WITHOUT_CONSENT', status: 'BLOCKED', reason: 'CONSENT_REQUIRED' },
  status: 'ACTIVE',
  source: 'IMPORT',
  company: { id: '00000000-0000-7000-8000-0000000000c9', name: 'Brightdesk' },
  createdAt: '2026-12-03T10:00:00.000Z',
  deletedAt: null,
});
const initial = { data: [contact(ID1, 'Ann Lee'), contact(ID2, 'Bo Chen')], nextCursor: null };

describe('pure helpers', () => {
  it('sends multi-value filters as comma lists and counts active filters', () => {
    const values = { country: ['DE', 'FR'], source: [], seniority: ['VP'] };
    expect(filterParams(values)).toEqual({
      country: 'DE,FR',
      source: undefined,
      seniority: 'VP',
    });
    expect(activeFilterCount(values)).toBe(2);
  });

  it('summarises a bulk result with the skip reasons (PRD §9.2)', () => {
    bulkToast({ action: 'delete', updated: 3, skipped: [], contactsNotRestored: 0 }, 'contact');
    expect(toastSuccess).toHaveBeenCalledWith(
      '3 contacts deleted. You can restore them for 30 days.',
    );
    bulkToast(
      {
        action: 'restore',
        updated: 1,
        skipped: [
          { id: ID1, reason: 'EMAIL_TAKEN' },
          { id: ID2, reason: 'EMAIL_TAKEN' },
        ],
        contactsNotRestored: 0,
      },
      'contact',
    );
    expect(toastWarning.mock.calls[0]![0]).toMatch(/^1 contact restored\. 2 skipped: /);
    // A restored company whose contacts did not all fit in the plan (P5.3).
    toastWarning.mockClear();
    bulkToast({ action: 'restore', updated: 1, skipped: [], contactsNotRestored: 3 }, 'company');
    expect(toastWarning.mock.calls[0]![0]).toMatch(/3 contacts/);
  });
});

describe('ContactsView (DISC-05)', () => {
  it('selects rows and offers bulk actions by role: Owner can delete and export', async () => {
    wrap(<ContactsView initial={initial} />);
    expect(screen.getByRole('button', { name: /Export CSV/ })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Bulk actions' })).toBeNull();
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Ann Lee' })[0]!);
    const bar = screen.getByRole('region', { name: 'Bulk actions' });
    expect(within(bar).getByText('1 selected')).toBeTruthy();
    for (const name of [/Add to list/, /Exclude/, /Delete/]) {
      expect(await within(bar).findByRole('button', { name })).toBeTruthy();
    }
    // Page select-all, then delete through the confirmation.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all on this page' }));
    expect(within(bar).getByText('2 selected')).toBeTruthy();
    fetchMock.mockImplementationOnce(() =>
      reply({ action: 'delete', updated: 2, skipped: [], contactsNotRestored: 0 }),
    );
    fireEvent.click(within(bar).getByRole('button', { name: /Delete/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete 2 contacts' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/contacts/bulk'))!;
    expect(String(url)).toBe('/api/v1/workspaces/w1/contacts/bulk');
    expect(JSON.parse(String(init!.body))).toEqual({ action: 'delete', ids: [ID1, ID2] });
    expect((init!.headers as Record<string, string>)['idempotency-key']).toBeTruthy();
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Bulk actions' })).toBeNull());
  });

  it('Members edit but cannot delete, restore or export', async () => {
    wrap(<ContactsView initial={initial} />, MEMBER);
    expect(screen.queryByRole('button', { name: /Export CSV/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Recently deleted' })).toBeNull();
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Bo Chen' })[0]!);
    const bar = screen.getByRole('region', { name: 'Bulk actions' });
    expect(await within(bar).findByRole('button', { name: /Exclude/ })).toBeTruthy();
    expect(within(bar).queryByRole('button', { name: /Delete/ })).toBeNull();
  });

  it('Read-only sees no write actions', async () => {
    wrap(<ContactsView initial={initial} />, READ_ONLY);
    expect(screen.queryByRole('button', { name: /Add contact/ })).toBeNull();
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Ann Lee' })[0]!);
    const bar = screen.getByRole('region', { name: 'Bulk actions' });
    // The actions load on demand: be sure they had the chance to appear.
    await act(async () => void (await import('./records/bulk-actions')));
    expect(within(bar).queryByRole('button', { name: /Exclude|Delete|Add to list/ })).toBeNull();
  });

  it('shows card checkboxes on mobile only in Select mode', () => {
    wrap(<ContactsView initial={initial} />);
    const before = screen.getAllByRole('checkbox', { name: 'Select Ann Lee' }).length;
    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    expect(screen.getAllByRole('checkbox', { name: 'Select Ann Lee' }).length).toBe(before + 1);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.getAllByRole('checkbox', { name: 'Select Ann Lee' }).length).toBe(before);
  });

  it('the Recently deleted view offers Restore only', async () => {
    fetchMock.mockImplementation(() =>
      reply({
        data: [{ ...contact(ID1, 'Ann Lee'), deletedAt: '2026-12-02T10:00:00.000Z' }],
        nextCursor: null,
      }),
    );
    wrap(<ContactsView initial={initial} />);
    fireEvent.click(screen.getByRole('button', { name: 'Recently deleted' }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/contacts?deleted=true'))).toBe(
        true,
      ),
    );
    fireEvent.click((await screen.findAllByRole('checkbox', { name: 'Select Ann Lee' }))[0]!);
    const bar = screen.getByRole('region', { name: 'Bulk actions' });
    expect(await within(bar).findByRole('button', { name: /Restore/ })).toBeTruthy();
    expect(within(bar).queryByRole('button', { name: /Delete|Exclude/ })).toBeNull();
  });
});

describe('FilterBar', () => {
  it('shows applied filters as removable chips', () => {
    const onChange = vi.fn();
    wrap(
      <FilterBar
        filters={[
          {
            key: 'country',
            label: 'Country',
            options: [
              { value: 'DE', label: 'Germany' },
              { value: 'FR', label: 'France' },
            ],
          },
        ]}
        values={{ country: ['DE', 'FR'] }}
        onChange={onChange}
        sort="-createdAt"
        onSort={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: /Filters \(1\)/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Country Germany' }));
    expect(onChange).toHaveBeenCalledWith({ country: ['FR'] });
  });
});

describe('AddContactButton (DISC-06 AC1)', () => {
  it('requires a lawful basis, then posts the contact', async () => {
    fetchMock.mockImplementation((url) =>
      String(url).endsWith('/icps') ? reply({ profiles: [] }) : reply({}, 500),
    );
    wrap(<AddContactButton />);
    fireEvent.click(screen.getByRole('button', { name: /Add contact/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Business email'), {
      target: { value: 'ann@brightdesk.io' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add contact' }));
    expect(
      await within(dialog).findByText('Choose the lawful basis for storing this contact.'),
    ).toBeTruthy();
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/contacts'))).toBe(false);

    fetchMock.mockImplementation((url) =>
      String(url).endsWith('/icps')
        ? reply({ profiles: [] })
        : reply(
            {
              type: 'about:blank',
              title: 'Conflict',
              status: 409,
              code: 'CONFLICT',
              errors: [{ pointer: '/email', code: 'duplicate', message: 'Exists' }],
              contactId: ID1,
            },
            409,
          ),
    );
    fireEvent.click(within(dialog).getAllByRole('radio')[0]!);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add contact' }));
    expect(
      await within(dialog).findByText('This contact already exists in your workspace.'),
    ).toBeTruthy();
    const post = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/contacts'))!;
    expect(JSON.parse(String(post[1]!.body))).toMatchObject({
      email: 'ann@brightdesk.io',
      lawfulBasis: expect.any(String),
    });
  });
});

const detail: ContactDetail = {
  ...contact(ID1, 'Ann Lee'),
  source: 'MANUAL',
  rowVersion: 3,
  firstName: 'Ann',
  lastName: 'Lee',
  doNotContactReason: null,
  linkedinUrl: null,
  timezone: null,
  lawfulBasis: 'LEGITIMATE_INTEREST',
  countryPolicy: {
    policy: 'BLOCK_WITHOUT_CONSENT',
    status: 'BLOCKED',
    reason: 'CONSENT_REQUIRED',
    unknownCountry: false,
    note: 'Only contacts with consent can be emailed.',
  },
  suppressed: false,
  emailConfidence: null,
  verification: null,
  leads: [],
  provenance: [
    {
      field: 'title',
      provider: 'manual',
      sourceType: 'MANUAL',
      lawfulBasis: 'LEGITIMATE_INTEREST',
      retrievedAt: '2026-12-03T10:00:00.000Z',
      observedAt: '2026-12-03T10:00:00.000Z',
    },
  ],
  activity: [],
} as ContactDetail;

describe('Contact detail (DISC-06, CMP-03)', () => {
  it('shows the country policy with its note, and the suppressed state (CMP-01, CMP-02)', () => {
    const { unmount } = wrap(<ContactDetailView contact={detail} />);
    expect(screen.getByText('Blocked: needs consent')).toBeTruthy();
    expect(screen.getByText('Only contacts with consent can be emailed.')).toBeTruthy();
    expect(screen.queryByText('Suppressed')).toBeNull();
    unmount();
    wrap(<ContactDetailView contact={{ ...detail, suppressed: true }} />);
    expect(screen.getByText('Suppressed')).toBeTruthy();
  });

  it('shows how the contact was collected and the source of each field', () => {
    wrap(<ContactDetailView contact={detail} />);
    expect(screen.getByText(/Added by hand/)).toBeTruthy();
    expect(screen.getByText(/Entered by hand · Legitimate interest · /)).toBeTruthy();
  });

  it('edit sends only changed fields with If-Match, and reloads on a stale version', async () => {
    fetchMock.mockImplementation(() =>
      reply({ type: 'about:blank', code: 'PRECONDITION_FAILED', status: 412, title: 'Stale' }, 412),
    );
    wrap(<EditContactDialog contact={detail} open onOpenChange={vi.fn()} />);
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Job title'), {
      target: { value: 'VP Support' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(`/api/v1/workspaces/w1/contacts/${ID1}`);
    expect(init!.method).toBe('PATCH');
    expect((init!.headers as Record<string, string>)['if-match']).toBe('W/"3"');
    expect(JSON.parse(String(init!.body))).toEqual({ title: 'VP Support' });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(toastError.mock.calls[0]![0]).toMatch(/Someone else changed this record/);
  });
});
