// @vitest-environment jsdom
// INB-02 AC1/AC2, INB-03 AC1: what a reply means, the needs-review badge, the actions in the
// thread, changing the category (with a confirmation for Unsubscribe) and closing the reminder.
import type {
  ConversationDetail,
  ConversationItem,
  MembershipSummary,
  ReplyClassificationView,
} from '@lga/contracts';
import { TooltipProvider } from '@lga/ui/components/misc';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider } from '@/lib/workspace-context';
import { InboxView } from './outreach';
import { describeReplyAction } from './reply-card';

vi.setConfig({ testTimeout: 30_000 });
const CONVERSATION = '00000000-0000-7000-8000-000000000001';
const MESSAGE = '00000000-0000-7000-8000-000000000002';
const TASK = '00000000-0000-7000-8000-000000000003';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/acme/inbox',
  useSearchParams: () => new URLSearchParams({ c: CONVERSATION }),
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

const at = '2026-12-29T10:00:00.000Z';
const classification = (over: Partial<ReplyClassificationView> = {}): ReplyClassificationView => ({
  category: 'INTERESTED',
  originalCategory: null,
  confidence: 0.93,
  source: 'AI',
  sentiment: 'POSITIVE',
  summary: 'Wants to see a short demo.',
  extracted: { referral: null, questions: ['What does it cost?'] },
  injectionSuspected: false,
  needsReview: false,
  overriddenAt: null,
  actions: [
    { type: 'SEQUENCE_STOPPED', at, by: 'SYSTEM', undoneAt: null },
    { type: 'LEAD_STAGE', to: 'INTERESTED', leads: [], at, by: 'SYSTEM', undoneAt: null },
  ],
  ...over,
});
const item = (over: Partial<ConversationItem> = {}): ConversationItem => ({
  id: CONVERSATION,
  subject: 'Re: Idea',
  status: 'OPEN',
  isUnread: false,
  lastMessageAt: at,
  snippet: 'Sounds good',
  category: 'INTERESTED',
  needsReview: false,
  respondTaskId: null,
  contact: null,
  mailbox: { id: '00000000-0000-7000-8000-000000000004', emailAddress: 'sam@acme.test' },
  ...over,
});
const detail = (
  c: ReplyClassificationView | null,
  over: Partial<ConversationItem> = {},
): ConversationDetail => ({
  ...item(over),
  messages: [
    {
      id: MESSAGE,
      direction: 'INBOUND',
      fromEmail: 'lee@prospect.example',
      toEmails: ['sam@acme.test'],
      subject: 'Re: Idea',
      bodyText: 'Sounds good. What does it cost?',
      at,
      classification: c,
    },
  ],
});

const json = (body: unknown) =>
  Promise.resolve(
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } }),
  );
const method = (call: Parameters<typeof fetch>) => call[1]?.method ?? 'GET';
const writes = () => fetchMock.mock.calls.filter((c) => method(c) === 'PATCH');

function view(
  first: ConversationDetail,
  permissions: MembershipSummary['permissions'],
  next = first,
) {
  let current = first;
  fetchMock.mockImplementation((...call) => {
    const url = String(call[0]);
    if (method(call) === 'PATCH') {
      current = next;
      return url.includes('/tasks/')
        ? json({
            id: TASK,
            type: 'RESPOND_TO_REPLY',
            status: 'DONE',
            conversationId: CONVERSATION,
            completedAt: at,
          })
        : json(next);
    }
    return url.includes(`/conversations/${CONVERSATION}`)
      ? json(current)
      : json({ data: [current], nextCursor: null });
  });
  const m: MembershipSummary = {
    membershipId: 'm',
    roleKey: 'MEMBER',
    permissions,
    workspace: { id: 'w1', name: 'Acme', slug: 'acme', status: 'ACTIVE', planKey: 'growth' },
  };
  return render(
    <QueryClientProvider client={new QueryClient()}>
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
          <InboxView initial={{ data: [first], nextCursor: null }} />
        </WorkspaceProvider>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}
const card = () => screen.findByRole('region', { name: 'What this reply means' });
async function pick(name: string) {
  const trigger = within(await card()).getByRole('button', { name: 'Change category' });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name }));
}

describe('a classified reply (INB-02, INB-03)', () => {
  it('shows the category, confidence, summary, questions and what was done', async () => {
    view(detail(classification()), []);
    const c = await card();
    expect(c.textContent).toContain('Interested');
    expect(c.textContent).toContain('93% confidence');
    expect(c.textContent).toContain('Wants to see a short demo.');
    expect(c.textContent).toContain('What does it cost?');
    expect(within(c).getByRole('list', { name: 'What was done' }).textContent).toContain(
      'Lead marked as interested',
    );
    // Read-only people see it but cannot change it.
    expect(within(c).queryByRole('button')).toBeNull();
  });

  it('marks an unsure category and confirms it with one click', async () => {
    const unsure = classification({ confidence: 0.55, needsReview: true, actions: [] });
    const confirmed = classification({ confidence: 0.55, overriddenAt: at, actions: [] });
    view(detail(unsure, { needsReview: true }), ['classifications.override'], detail(confirmed));
    const c = await card();
    expect(within(c).getByText('Needs review')).toBeTruthy();
    fireEvent.click(within(c).getByRole('button', { name: 'Looks right' }));
    await waitFor(() => expect(c.textContent).toContain('Confirmed by a person'));
    expect(within(c).queryByText('Needs review')).toBeNull();
    expect(JSON.parse(String(writes()[0]![1]!.body))).toEqual({ category: 'INTERESTED' });
  });

  it('changes the category and shows what was taken back', async () => {
    const changed = classification({
      category: 'NOT_NOW',
      originalCategory: 'INTERESTED',
      overriddenAt: at,
      actions: [
        { type: 'LEAD_STAGE', to: 'INTERESTED', leads: [], at, by: 'SYSTEM', undoneAt: at },
      ],
    });
    view(detail(classification()), ['classifications.override'], detail(changed));
    await pick('Not now');
    await waitFor(async () => expect((await card()).textContent).toContain('was interested'));
    expect((await card()).textContent).toContain('taken back');
  });

  it('asks before unsubscribing, because it cannot be undone', async () => {
    view(detail(classification()), ['classifications.override']);
    await pick('Unsubscribe');
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('cannot undo');
    expect(writes()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Unsubscribe' }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(JSON.parse(String(writes()[0]![1]!.body))).toEqual({ category: 'UNSUBSCRIBE' });
  });

  it('closes the reminder to answer', async () => {
    const open = detail(classification(), { respondTaskId: TASK });
    view(open, ['inbox.reply'], detail(classification()));
    fireEvent.click(await screen.findByRole('button', { name: 'Mark done' }));
    await waitFor(() => expect(screen.queryByText(/waiting for your answer/)).toBeNull());
    expect(String(writes()[0]![0])).toContain(`/tasks/${TASK}`);
  });

  it('warns about a reply that tries to steer the AI', async () => {
    view(detail(classification({ injectionSuspected: true })), []);
    expect((await card()).textContent).toContain('steer the AI');
  });
});

it('describes every action without personal data', () => {
  const done = { at, by: 'SYSTEM' as const, undoneAt: null };
  expect(describeReplyAction({ type: 'SUPPRESSED', ...done })).toContain('Unsubscribed');
  expect(describeReplyAction({ type: 'SEQUENCE_PAUSED', until: at, ...done })).toContain('2026');
  expect(describeReplyAction({ type: 'BOUNCE_RECORDED', ...done })).toBe('Bounce recorded');
});
