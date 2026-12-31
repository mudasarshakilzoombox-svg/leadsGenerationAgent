// @vitest-environment jsdom
// INB-01, INB-04, INB-05 (ADR-0066): the suggestion never replaces typed text, one key per reply,
// why a reply cannot be sent, failed replies, done/snooze/assign with rollback, the keyboard.
import type { ConversationDetail, ReplySuggestion } from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { inboxShortcut, snoozeOptions } from './conversation-state';
import { InboxView } from './inbox-view';

vi.setConfig({ testTimeout: 30_000 });
const uuid = (n: number) => `00000000-0000-7000-8000-00000000000${n}`;
const [CONVERSATION, MESSAGE, SUGGESTION, REPLY, MAILBOX] = [1, 2, 3, 4, 5].map(uuid) as [
  string,
  string,
  string,
  string,
  string,
];
const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: toasts }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/inbox',
  useSearchParams: () => new URLSearchParams({ c: CONVERSATION }),
}));

const at = '2026-12-29T10:00:00.000Z';
const base: ConversationDetail = {
  id: CONVERSATION,
  subject: 'Re: Idea',
  status: 'OPEN',
  isUnread: false,
  lastMessageAt: at,
  snippet: 'Sounds good',
  category: 'INTERESTED',
  needsReview: false,
  respondTaskId: null,
  assignee: null,
  snoozedUntil: null,
  contact: null,
  mailbox: { id: MAILBOX, emailAddress: 'sam@acme.test' },
  messages: [
    {
      id: MESSAGE,
      direction: 'INBOUND',
      fromEmail: 'lee@prospect.example',
      toEmails: ['sam@acme.test'],
      subject: 'Re: Idea',
      bodyText: 'Sounds good.',
      bodyHtml: null,
      hasHiddenImages: false,
      attachments: [],
      sentBy: null,
      failure: null,
      at,
      classification: null,
    },
  ],
  pendingReplies: [],
  replyTo: { messageId: MESSAGE, email: 'lee@prospect.example' },
  replyBlock: null,
  autoSuggest: false,
  context: null,
};
const suggestion = (over: Partial<ReplySuggestion> = {}): ReplySuggestion => ({
  id: SUGGESTION,
  messageId: MESSAGE,
  version: 1,
  status: 'READY',
  bodyText: 'Hi Lee, pick a time.',
  failureCode: null,
  createdAt: at,
  ...over,
});

const fetchMock = vi.fn<typeof fetch>();
type Answer = (body: Record<string, unknown>) => { status?: number; body: unknown };
/** The server: GETs from `state`, writes from `on`. */
const server = {
  detail: base,
  suggestion: null as ReplySuggestion | null,
  mailboxes: [] as unknown[],
  on: {} as Record<string, Answer>,
};
const writes = (part: string) =>
  fetchMock.mock.calls.filter(
    (c) => (c[1]?.method ?? 'GET') !== 'GET' && String(c[0]).includes(part),
  );
const bodyOf = (call: Parameters<typeof fetch>) =>
  JSON.parse(String(call[1]!.body)) as Record<string, unknown>;

beforeEach(() => {
  Object.assign(server, { detail: base, suggestion: null, mailboxes: [], on: {} });
  window.sessionStorage.clear();
  toasts.success.mockReset();
  toasts.error.mockReset();
  fetchMock.mockReset();
  fetchMock.mockImplementation((url, init) => {
    const path = String(url).split('?')[0]!;
    const method = init?.method ?? 'GET';
    const reply = (body: unknown, status = 200) =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        }),
      );
    if (method !== 'GET') {
      const key = Object.keys(server.on).find((k) => `${method} ${path}`.endsWith(k));
      const r = key ? server.on[key]!(bodyOf([url, init])) : { body: server.detail };
      return reply(r.body, r.status);
    }
    if (path.endsWith('/suggestion')) return reply({ suggestion: server.suggestion });
    if (path.endsWith('/mailboxes'))
      return reply({ items: server.mailboxes, usage: { used: 0, limit: 1 } });
    if (path.endsWith('/members'))
      return reply({
        data: [
          {
            id: uuid(8),
            userId: uuid(8),
            name: 'Ana',
            email: 'ana@acme.test',
            roleKey: 'MEMBER',
            joinedAt: at,
          },
          {
            id: uuid(9),
            userId: uuid(9),
            name: 'Rob',
            email: 'rob@acme.test',
            roleKey: 'READ_ONLY',
            joinedAt: at,
          },
        ],
      });
    if (path.endsWith(CONVERSATION)) return reply(server.detail);
    return reply({ data: [server.detail], nextCursor: null });
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function view(permissions = ['inbox.reply', 'inbox.assign']) {
  const m = {
    membershipId: 'm',
    roleKey: 'MEMBER' as const,
    permissions,
    workspace: {
      id: 'w1',
      name: 'Acme',
      slug: 'acme',
      status: 'ACTIVE' as const,
      planKey: 'growth',
    },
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
          membership={m as never}
          memberships={[m as never]}
          projects={[]}
          project={null}
          unreadReplies={0}
        >
          <InboxView initial={{ data: [server.detail], nextCursor: null }} />
        </WorkspaceProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}
const box = () => screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Reply' });
const button = (name: string) => screen.findByRole<HTMLButtonElement>('button', { name });

describe('the suggested reply (INB-05)', () => {
  it('is asked for once when the thread opens, and put into the empty box to edit', async () => {
    server.detail = { ...base, autoSuggest: true };
    server.on['POST /api/v1/workspaces/w1/conversations/' + CONVERSATION + '/suggestion'] = () => {
      server.suggestion = suggestion();
      return {
        status: 202,
        body: { suggestion: suggestion({ status: 'PENDING', bodyText: null }) },
      };
    };
    view();
    await waitFor(async () => expect((await box()).value).toBe('Hi Lee, pick a time.'), {
      timeout: 5_000,
    });
    expect(writes('/suggestion').map(bodyOf)).toEqual([{ messageId: MESSAGE, again: false }]);
    expect(writes('/replies')).toHaveLength(0);
    // Removed by the person: it does not come back.
    fireEvent.change(await box(), { target: { value: '' } });
    expect((await box()).value).toBe('');
  });

  it('never replaces typed text without a click', async () => {
    window.sessionStorage.setItem(
      `lga_reply_${CONVERSATION}_${MESSAGE}`,
      JSON.stringify({ text: 'My own words', suggestionId: null }),
    );
    server.suggestion = suggestion();
    view();
    const use = await button('Use it instead');
    expect((await box()).value).toBe('My own words');
    fireEvent.click(use);
    expect((await box()).value).toBe('Hi Lee, pick a time.');
  });

  it('says when there is none and why; writing by hand still works', async () => {
    server.suggestion = suggestion({
      status: 'FAILED',
      bodyText: null,
      failureCode: 'NO_CREDITS',
    });
    view();
    expect(await screen.findByText(/credits are used up/)).toBeTruthy();
    fireEvent.change(await box(), { target: { value: 'By hand' } });
    expect((await button('Send reply')).disabled).toBe(false);
  });
});

describe('sending (INB-04)', () => {
  const replies = `POST /api/v1/workspaces/w1/conversations/${CONVERSATION}/replies`;
  it('uses the same key when the same text is sent again after an error', async () => {
    let fail = true;
    server.on[replies] = ({ bodyText }) => {
      if (fail) {
        fail = false;
        return { status: 500, body: { title: 'x', status: 500, code: 'INTERNAL' } };
      }
      const queued = {
        id: REPLY,
        status: 'QUEUED' as const,
        reasonCode: null,
        bodyText: String(bodyText),
        authorName: null,
        createdAt: at,
      };
      server.detail = { ...base, pendingReplies: [queued] };
      return { status: 202, body: queued };
    };
    view();
    fireEvent.change(await box(), { target: { value: 'See you Tuesday' } });
    fireEvent.click(await button('Send reply'));
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    expect((await box()).value).toBe('See you Tuesday');
    fireEvent.click(await button('Send reply'));
    await waitFor(async () => expect((await box()).value).toBe(''));
    const keys = writes('/replies').map((c) => new Headers(c[1]!.headers).get('idempotency-key'));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(bodyOf(writes('/replies')[1]!)).toEqual({
      messageId: MESSAGE,
      bodyText: 'See you Tuesday',
    });
    const messages = screen.getByRole('group', { name: 'Messages' });
    expect(within(messages).getByText('Sending…')).toBeTruthy();

    // Sent: the next poll has it as a message.
    server.detail = base;
    await waitFor(() => expect(toasts.success).toHaveBeenCalledWith('Reply sent.'), {
      timeout: 5_000,
    });
  });

  it('shows why a reply was not sent and puts the text back', async () => {
    server.detail = {
      ...base,
      pendingReplies: [
        {
          id: REPLY,
          status: 'FAILED',
          reasonCode: 'NOT_DELIVERED',
          bodyText: 'Lost words',
          authorName: 'O',
          createdAt: at,
        },
      ],
    };
    view();
    expect(await screen.findByText(/it never left your mailbox/)).toBeTruthy();
    fireEvent.click(await button('Edit and send again'));
    await waitFor(async () => expect((await box()).value).toBe('Lost words'));
  });

  it.each([
    ['SENDING_OFF', /switched off/, null],
    ['SUPPRESSED', /suppression list/, 'Open compliance settings'],
    ['MAILBOX_NOT_CONNECTED', /not connected/, 'Reconnect the mailbox'],
  ] as const)('explains %s instead of a box', async (replyBlock, text, link) => {
    server.detail = { ...base, replyBlock };
    view();
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Reply' })).toBeNull();
    if (link) expect(screen.getByRole('link', { name: link })).toBeTruthy();
  });

  it('gives Read-only people the thread without actions', async () => {
    view([]);
    expect(await screen.findByText(/You can read this conversation/)).toBeTruthy();
    expect(screen.queryByRole('toolbar')).toBeNull();
    expect(writes('')).toHaveLength(0);
  });
});

describe('the state of a conversation (INB-04 AC3)', () => {
  const patch = `PATCH /api/v1/workspaces/w1/conversations/${CONVERSATION}`;
  it('marks it read when it is opened, once', async () => {
    server.detail = { ...base, isUnread: true };
    server.on[patch] = () => ({ body: (server.detail = base) });
    view();
    await waitFor(() => expect(writes(CONVERSATION).map(bodyOf)).toEqual([{ isUnread: false }]));
  });

  it('takes "Done" back when the server refuses', async () => {
    let answer: (() => void) | null = null;
    const usual = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url, init) =>
      init?.method === 'PATCH'
        ? new Promise((resolve) => {
            answer = () =>
              resolve(
                new Response(JSON.stringify({ title: 'x', status: 500, code: 'INTERNAL' }), {
                  status: 500,
                }),
              );
          })
        : usual(url, init),
    );
    view();
    fireEvent.click(await button('Mark done'));
    // Shown before the server answered.
    expect(await button('Reopen')).toBeTruthy();
    await waitFor(() => expect(answer).not.toBeNull());
    answer!();
    expect(await button('Mark done')).toBeTruthy();
    expect(toasts.error).toHaveBeenCalled();
  });

  it('assigns to people who can reply, with the keyboard too', async () => {
    server.on[`PUT /api/v1/workspaces/w1/conversations/${CONVERSATION}/assignee`] = ({
      userId,
    }) => ({ body: { ...base, assignee: { userId, name: 'Ana' } } });
    view();
    await box();
    fireEvent.keyDown(document.body, { key: 'a' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Ana' }));
    expect(screen.queryByRole('menuitem', { name: 'Rob' })).toBeNull();
    await waitFor(() => expect(bodyOf(writes('/assignee')[0]!)).toEqual({ userId: uuid(8) }));
  });

  it('R goes to the box, E is done, J finds the row', async () => {
    view();
    const el = await box();
    fireEvent.keyDown(document.body, { key: 'r' });
    expect(document.activeElement).toBe(el);
    fireEvent.keyDown(el, { key: 'e' });
    expect(writes(CONVERSATION)).toHaveLength(0);
    fireEvent.keyDown(el, { key: 'Escape' });
    fireEvent.keyDown(document.body, { key: 'j' });
    expect(document.activeElement?.textContent).toContain('Re: Idea');
    fireEvent.keyDown(document.body, { key: 'e' });
    await waitFor(() => expect(bodyOf(writes(CONVERSATION)[0]!)).toEqual({ status: 'CLOSED' }));
  });
});

it('ignores shortcuts with a modifier, while typing and in menus', () => {
  const el = (html: string) => {
    const d = document.createElement('div');
    d.innerHTML = html;
    return d.firstElementChild!.firstElementChild ?? d.firstElementChild!;
  };
  const press = (key: string, target: Element = document.body, ctrlKey = false) =>
    inboxShortcut({ key, target, ctrlKey, metaKey: false, altKey: false });
  expect(press('s')).toBe('snooze');
  expect(press('r', document.body, true)).toBeNull();
  expect(press('e', el('<textarea></textarea>'))).toBeNull();
  expect(press('a', el('<div role="menu"><span></span></div>'))).toBeNull();
});

it('offers snooze times in the future, Monday never today', () => {
  // Monday 28 December 2026.
  const now = new Date(2026, 11, 28, 15, 0);
  const options = snoozeOptions(now);
  expect(options.every((o) => o.until > now)).toBe(true);
  expect(options.at(-1)!.until).toEqual(new Date(2027, 0, 4, 9, 0));
  expect(
    snoozeOptions(new Date(2026, 11, 27, 9, 0))
      .at(-1)!
      .until.getDate(),
  ).toBe(28);
});
