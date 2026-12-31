// @vitest-environment jsdom
// MTG-02: logging a meeting names the sequences that stop, sends one key per content, changes only
// what was edited, and is hidden without the permission. NOT-01, NOT-02: the bell and the settings.
import type { MeetingForm, MeetingItem, MembershipSummary, NotificationItem } from '@lga/contracts';
import { parseNotificationPreferences } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { inboxShortcut } from '../inbox/conversation-state';
import { NotificationBell } from '../notifications/bell';
import { NotificationPreferencesCard } from '../notifications/preferences';
import { LogMeetingButton } from './meeting-actions';
import { MeetingsView } from './meetings-view';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/meetings',
  useSearchParams: () => new URLSearchParams(),
}));

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': status < 400 ? 'application/json' : 'application/problem+json',
      },
    }),
  );
const writes = () =>
  fetchMock.mock.calls
    .filter((c) => (c[1]?.method ?? 'GET') !== 'GET')
    .map(([url, init]) => ({
      url: String(url).replace('/api/v1/workspaces/w1', ''),
      method: init?.method,
      headers: new Headers(init?.headers),
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    }));

const meeting = (over: Partial<MeetingItem> = {}): MeetingItem => ({
  id: id(1),
  status: 'BOOKED',
  source: 'MANUAL',
  provider: 'MANUAL',
  startsAt: '2027-01-05T09:00:00.000Z',
  endsAt: '2027-01-05T09:30:00.000Z',
  timezone: 'Europe/Berlin',
  meetingUrl: null,
  contact: { id: id(2), fullName: 'Lee Park', email: 'lee@prospect.example' },
  campaign: null,
  hostName: 'Sam',
  hostUserId: id(3),
  conversationId: null,
  notes: null,
  rowVersion: 4,
  ...over,
});
const formData = (over: Partial<MeetingForm> = {}): MeetingForm => ({
  contact: { id: id(2), fullName: 'Lee Park', email: 'lee@prospect.example' },
  leads: [{ id: id(5), icpName: 'Agencies', stage: 'INTERESTED' }],
  defaultLeadId: id(5),
  sequences: [{ campaignId: id(6), name: 'Winter outreach' }],
  hosts: [{ userId: id(3), name: 'Sam' }],
  timezone: 'Europe/Berlin',
  meetings: [],
  ...over,
});

function show(ui: ReactNode, permissions: MembershipSummary['permissions'] = ['meetings.manage']) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TooltipProvider>
        <WorkspaceProvider
          user={{
            id: id(3),
            email: 'sam@acme.test',
            name: 'Sam',
            emailVerified: true,
            isPlatformAdmin: false,
            locale: null,
            timezone: null,
            hasPassword: true,
          }}
          membership={{
            membershipId: 'm',
            roleKey: 'MEMBER',
            permissions,
            workspace: {
              id: 'w1',
              name: 'Acme',
              slug: 'acme',
              status: 'ACTIVE',
              planKey: 'growth',
            },
          }}
          memberships={[]}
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

describe('logging a meeting (MTG-02)', () => {
  it('names the sequence that stops and retries with the same key', async () => {
    let answer = () => json({ title: 'Down', status: 503, code: 'UNAVAILABLE' }, 503);
    fetchMock.mockImplementation((url, init) =>
      init?.method === 'POST'
        ? answer()
        : String(url).includes('/meetings/form')
          ? json(formData())
          : json({}),
    );
    show(<LogMeetingButton target={{ contactId: id(2) }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Log meeting' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Winter outreach')).toBeTruthy();
    const submit = within(dialog).getByRole('button', { name: 'Log meeting' });

    // Without a date nothing is sent.
    fireEvent.click(submit);
    expect(await within(dialog).findByText('Choose a date.')).toBeTruthy();
    expect(writes()).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText('Date'), { target: { value: '2027-01-05' } });
    fireEvent.change(within(dialog).getByLabelText('Start time'), { target: { value: '10:00' } });
    fireEvent.click(submit);
    await waitFor(() => expect(writes()).toHaveLength(1));
    answer = () => json(meeting(), 201);
    await waitFor(() => expect((submit as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    const [first, second] = writes();
    expect(first!.url).toBe('/meetings');
    expect(first!.body).toEqual({
      contactId: id(2),
      date: '2027-01-05',
      time: '10:00',
      timezone: 'Europe/Berlin',
      durationMinutes: 30,
      leadId: id(5),
      hostUserId: id(3),
      meetingUrl: null,
      notes: null,
    });
    expect(first!.headers.get('idempotency-key')).toBeTruthy();
    expect(second!.headers.get('idempotency-key')).toBe(first!.headers.get('idempotency-key'));
  });

  it('shows a field error of the server at the field', async () => {
    fetchMock.mockImplementation((_url, init) =>
      init?.method === 'POST'
        ? json(
            {
              type: 'about:blank',
              title: 'Invalid',
              status: 400,
              code: 'VALIDATION_FAILED',
              errors: [{ pointer: '/time', code: 'invalid', message: 'This time does not exist.' }],
            },
            400,
          )
        : json(formData()),
    );
    show(<LogMeetingButton target={{ conversationId: id(9) }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Log meeting' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(await within(dialog).findByLabelText('Date'), {
      target: { value: '2027-03-28' },
    });
    fireEvent.change(within(dialog).getByLabelText('Start time'), { target: { value: '02:30' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Log meeting' }));
    expect(await within(dialog).findByText('This time does not exist.')).toBeTruthy();
    expect(document.activeElement).toBe(within(dialog).getByLabelText('Start time'));
  });

  it('changes only what was edited and cancels, with If-Match', async () => {
    fetchMock.mockImplementation((url, init) =>
      init?.method
        ? json(init.method === 'GET' ? pick(String(url)) : meeting({ rowVersion: 5 }))
        : json(pick(String(url))),
    );
    const pick = (url: string) =>
      url.includes('/form') ? formData({ meetings: [meeting()] }) : { data: [meeting()] };
    show(<MeetingsView upcoming={[meeting()]} />);
    // 09:00 UTC is 10:00 in Berlin, the zone of the meeting.
    expect(screen.getByText(/10:00/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Change meeting with Lee Park' }));
    const dialog = await screen.findByRole('dialog');
    const time = await within(dialog).findByLabelText<HTMLInputElement>('Start time');
    expect(time.value).toBe('10:00');
    fireEvent.change(time, { target: { value: '11:15' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toMatchObject({
      url: `/meetings/${id(1)}`,
      method: 'PATCH',
      body: { time: '11:15' },
    });
    expect(writes()[0]!.headers.get('if-match')).toBe('W/"4"');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Cancel meeting with Lee Park' }));
    const confirm = await screen.findByRole('dialog');
    expect(within(confirm).getByText(/Stopped sequences stay stopped/)).toBeTruthy();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel meeting' }));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]!.url).toBe(`/meetings/${id(1)}/cancel`);
  });

  it('hides every action without meetings.manage, and shows the empty state', () => {
    fetchMock.mockImplementation(() => json({ data: [] }));
    show(<MeetingsView upcoming={[meeting()]} />, []);
    expect(screen.queryByRole('button', { name: /Log meeting|Change|Cancel/ })).toBeNull();
    cleanup();
    show(<MeetingsView upcoming={[]} />, []);
    expect(screen.getByText('No upcoming meetings')).toBeTruthy();
  });

  it('keeps the inbox open when Escape closes a dialog', () => {
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const input = dialog.appendChild(document.createElement('input'));
    const press = (target: EventTarget) =>
      inboxShortcut({ key: 'Escape', target, metaKey: false, ctrlKey: false, altKey: false });
    expect(press(input)).toBeNull();
    expect(press(document.createElement('input'))).toBe('escape');
  });
});

const notification = (over: Partial<NotificationItem> = {}): NotificationItem => ({
  id: id(20),
  type: 'reply.needs_response',
  title: 'Lee Park replied',
  body: 'Interested',
  path: `inbox?c=${id(9)}`,
  createdAt: '2026-12-29T10:00:00.000Z',
  readAt: null,
  ...over,
});

describe('notifications (NOT-01, NOT-02)', () => {
  const serve = (rows: NotificationItem[], unread: number) =>
    fetchMock.mockImplementation((url, init) => {
      if (init?.method === 'POST') return Promise.resolve(new Response(null, { status: 204 }));
      return String(url).includes('unread-count')
        ? json({ unread })
        : json({ data: rows, nextCursor: null });
    });

  it('counts, links and marks as read', async () => {
    serve(
      [
        notification(),
        notification({ id: id(21), type: 'import.finished', title: 'Import done', path: null }),
      ],
      2,
    );
    show(<NotificationBell />);
    fireEvent.click(await screen.findByRole('button', { name: /^Notifications\s*2\s*unread$/ }));
    const link = await screen.findByRole('link', { name: /Lee Park replied/ });
    expect(link.getAttribute('href')).toBe(`/acme/inbox?c=${id(9)}`);
    // Nothing to open: a button that marks it as read.
    fireEvent.click(screen.getByRole('button', { name: /Import done/ }));
    await waitFor(() =>
      expect(writes().map((w) => w.url)).toEqual([`/notifications/${id(21)}/read`]),
    );
    const all = screen.getByRole<HTMLButtonElement>('button', { name: 'Mark all as read' });
    await waitFor(() => expect(all.disabled).toBe(false));
    fireEvent.click(all);
    await waitFor(() => expect(writes().at(-1)!.url).toBe('/notifications/read-all'));
  });

  it('says when there is nothing, and when it could not load', async () => {
    serve([], 0);
    show(<NotificationBell />);
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(await screen.findByText('Nothing yet')).toBeTruthy();
    cleanup();
    fetchMock.mockImplementation(() => json({ title: 'x', status: 500, code: 'INTERNAL' }, 500));
    show(<NotificationBell />);
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    expect(await screen.findByText('This section could not be loaded')).toBeTruthy();
  });

  it('turns an optional email off, and locks the critical ones', async () => {
    let stored = parseNotificationPreferences(null);
    fetchMock.mockImplementation((_url, init) => {
      if (init?.method === 'PATCH') stored = { ...stored, dailyDigest: false };
      return json(stored);
    });
    show(<NotificationPreferencesCard />);
    const digest = await screen.findByRole<HTMLInputElement>('checkbox', { name: /Daily summary/ });
    expect(digest.checked).toBe(true);
    const locked = screen.getByRole<HTMLInputElement>('checkbox', { name: /Mailbox problems/ });
    expect([locked.checked, locked.disabled]).toEqual([true, true]);
    fireEvent.click(digest);
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]!.body).toEqual({ dailyDigest: false });
    await waitFor(() => expect(digest.checked).toBe(false));
  });
});
