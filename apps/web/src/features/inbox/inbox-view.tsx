'use client';

// The unified inbox (PRD INB-01, INB-04; ADR-0066): conversations of every mailbox, starting with
// the ones a person has to act on. Three panes from 1280 px, two from 1024 px, one on phones.
import { RelativeTime } from '@/components/local-time';
import {
  type ConversationFilter,
  type ConversationItem,
  ConversationItemSchema,
  type Mailbox,
  type MailboxList,
  MailboxListSchema,
  REPLY_CATEGORIES,
  REPLY_CATEGORY_LABELS,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { cn } from '@lga/ui/lib/utils';
import { useQuery } from '@tanstack/react-query';
import { CircleAlert, Inbox, SlidersHorizontal } from 'lucide-react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { StepLoading } from '@/components/lazy-dialog';
import { EmptyState, ErrorPanel, TableSkeleton } from '@/components/states';
import { FilterPills, PageHeader, SearchInput } from '@/components/data';
import { LoadMore } from '@/components/data-table';
import { api } from '@/lib/api/client';
import { initials } from '@/lib/format';
import { useWorkspaceList } from '@/lib/use-list';
import { useWorkspace } from '@/lib/workspace-context';
import { NeedsReviewBadge, ReplyCategoryBadge } from '../reply-card';
import { inboxShortcut } from './conversation-state';

const ThreadPane = dynamic(() => import('./thread').then((m) => m.ThreadPane), {
  loading: StepLoading,
});

const VIEWS: { value: ConversationFilter; label: string }[] = [
  { value: 'needs_attention', label: 'Needs attention' },
  { value: 'all', label: 'All' },
  { value: 'unread', label: 'Unread' },
  { value: 'other', label: 'Other' },
  { value: 'snoozed', label: 'Snoozed' },
  { value: 'done', label: 'Done' },
];

const NOTHING: Partial<Record<ConversationFilter, { title: string; description: string }>> = {
  needs_attention: {
    title: 'Nothing needs attention 🎉',
    description: 'New replies appear here within 5 minutes.',
  },
  all: { title: 'No replies yet', description: 'Replies appear here within 5 minutes.' },
  other: {
    title: 'No other mail',
    description: 'Mail that matches none of your contacts appears here.',
  },
  snoozed: { title: 'Nothing is snoozed', description: 'Snoozed conversations wait here.' },
  done: { title: 'Nothing is done yet', description: 'Conversations you finish move here.' },
};

type Narrow = Partial<Record<'category' | 'mailbox' | 'campaign' | 'project' | 'assignee', string>>;

export function InboxView({
  initial,
  initialMailboxes,
}: {
  initial: { data: ConversationItem[]; nextCursor: string | null };
  initialMailboxes?: MailboxList;
}) {
  const pathname = usePathname();
  const search = useSearchParams();
  const { base, membership } = useWorkspace();
  const selected = search.get('c');
  const [filter, setFilter] = useState<ConversationFilter>('needs_attention');
  const [q, setQ] = useState('');
  const [narrow, setNarrow] = useState<Narrow>({});
  const [open, setOpen] = useState(false);
  const query = useWorkspaceList(
    'conversations',
    ConversationItemSchema,
    { filter, q: q || undefined, ...narrow },
    { ...initial, params: { filter: 'needs_attention', q: undefined } },
    { pollWhile: () => true, pollMs: 60_000 },
  );
  const mailboxes = useQuery({
    queryKey: ['ws', membership.workspace.id, 'mailboxes'],
    queryFn: () => api(`${base}/mailboxes`, MailboxListSchema),
    initialData: initialMailboxes,
  });
  const boxes = mailboxes.data?.items ?? [];
  // Shallow URL update (Next keeps useSearchParams in sync): no server re-render per click.
  const select = (id: string | null) =>
    window.history.replaceState(null, '', id ? `${pathname}?c=${id}` : pathname);

  // J and K move through the list; Enter opens the row (it is a button).
  const rows = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = inboxShortcut(e);
      if (action !== 'next' && action !== 'previous') return;
      const buttons = [...(rows.current?.querySelectorAll('button') ?? [])];
      if (buttons.length === 0) return;
      e.preventDefault();
      const focused = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const at = focused >= 0 ? focused : buttons.findIndex((b) => b.ariaCurrent === 'true');
      const next = at < 0 ? 0 : at + (action === 'next' ? 1 : -1);
      buttons[Math.min(Math.max(next, 0), buttons.length - 1)]!.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const narrowed = Object.values(narrow).filter(Boolean).length;
  const empty =
    q || narrowed ? undefined : (NOTHING[filter] as { title: string; description: string });

  return (
    <div className="space-y-4">
      <PageHeader
        title="Inbox"
        description="Replies from every connected mailbox, classified by intent."
      />
      <SyncProblems mailboxes={boxes} />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,340px)_minmax(0,1fr)] xl:grid-cols-[minmax(0,280px)_minmax(0,1fr)] 2xl:grid-cols-[minmax(0,340px)_minmax(0,1fr)]">
        <div
          className={cn(
            'space-y-3 lg:max-h-[calc(100dvh-9rem)] lg:overflow-y-auto lg:p-1',
            selected && 'hidden lg:block',
          )}
        >
          <SearchInput value={q} onChange={setQ} placeholder="Search subject or contact" />
          <FilterPills<ConversationFilter>
            label="View"
            value={filter}
            onChange={(v) => setFilter(v || 'needs_attention')}
            options={VIEWS}
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 text-muted-foreground sm:min-h-8"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <SlidersHorizontal aria-hidden /> Filters{narrowed > 0 ? ` (${narrowed})` : ''}
          </Button>
          {open && <Filters value={narrow} onChange={setNarrow} mailboxes={boxes} />}
          {query.isPending ? (
            <TableSkeleton rows={6} columns={1} />
          ) : query.isError ? (
            <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />
          ) : query.rows.length === 0 ? (
            <EmptyState
              icon={Inbox}
              title={empty?.title ?? 'Nothing matches'}
              description={empty?.description ?? 'Try another filter.'}
              action={
                q || narrowed > 0 ? (
                  <Button
                    variant="outline"
                    className="h-11 sm:h-9"
                    onClick={() => {
                      setQ('');
                      setNarrow({});
                    }}
                  >
                    Clear filters
                  </Button>
                ) : filter === 'needs_attention' ? (
                  <Button
                    variant="outline"
                    className="h-11 sm:h-9"
                    onClick={() => setFilter('all')}
                  >
                    Show all conversations
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <ul
              ref={rows}
              aria-label="Conversations"
              className="divide-y overflow-hidden rounded-lg border bg-card"
            >
              {query.rows.map((c) => (
                <li key={c.id}>
                  <Row item={c} current={selected === c.id} onSelect={() => select(c.id)} />
                </li>
              ))}
            </ul>
          )}
          <LoadMore
            hasMore={Boolean(query.hasNextPage)}
            loading={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          />
        </div>
        <div className={cn('min-w-0', !selected && 'hidden lg:block')}>
          {selected ? (
            <ThreadPane
              key={selected}
              id={selected}
              images={search.get('images')}
              onBack={() => select(null)}
            />
          ) : (
            <div className="flex min-h-[60dvh] flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
              <p>Select a conversation to read it.</p>
              <p className="text-xs">
                Keyboard: J and K move, Enter opens, R replies, A assigns, S snoozes, E marks as
                done, Esc closes.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function Row({
  item: c,
  current,
  onSelect,
}: {
  item: ConversationItem;
  current: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={current ? 'true' : undefined}
      className={cn(
        'flex w-full gap-3 p-3 text-left -outline-offset-2 hover:bg-muted/50',
        current && 'bg-muted',
      )}
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium">
        {initials(c.contact?.fullName)}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2">
          <span className={cn('truncate text-sm', c.isUnread ? 'font-semibold' : 'font-medium')}>
            {c.contact?.fullName ?? c.contact?.email ?? 'Unknown sender'}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground">
            <RelativeTime iso={c.lastMessageAt} />
          </span>
        </span>
        <span className="block truncate text-sm">{c.subject ?? '(no subject)'}</span>
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate text-xs text-muted-foreground">{c.snippet}</span>
          {c.needsReview ? (
            <NeedsReviewBadge />
          ) : (
            c.category && <ReplyCategoryBadge category={c.category} />
          )}
        </span>
        {c.assignee && (
          <span className="block truncate text-xs text-muted-foreground">
            Assigned to {c.assignee.name}
          </span>
        )}
      </span>
      {c.isUnread && (
        <span className="mt-1.5 size-2 shrink-0 rounded-full bg-brand">
          <span className="sr-only">Unread</span>
        </span>
      )}
    </button>
  );
}

const ANY = 'any';

function Filters({
  value,
  onChange,
  mailboxes,
}: {
  value: Narrow;
  onChange: (next: Narrow) => void;
  mailboxes: Mailbox[];
}) {
  const { projects } = useWorkspace();
  const fields: {
    key: keyof Narrow;
    label: string;
    options: { value: string; label: string }[];
  }[] = [
    {
      key: 'category',
      label: 'Category',
      options: REPLY_CATEGORIES.map((c) => ({ value: c, label: REPLY_CATEGORY_LABELS[c] })),
    },
    {
      key: 'assignee',
      label: 'Assigned to',
      options: [
        { value: 'me', label: 'Me' },
        { value: 'none', label: 'Nobody' },
      ],
    },
    {
      key: 'mailbox',
      label: 'Mailbox',
      options: mailboxes.map((m) => ({ value: m.id, label: m.emailAddress })),
    },
    {
      key: 'campaign',
      label: 'Campaign',
      options: projects.flatMap((p) => p.campaigns).map((c) => ({ value: c.id, label: c.name })),
    },
    {
      key: 'project',
      label: 'Project',
      options: projects.map((p) => ({ value: p.id, label: p.name })),
    },
  ];
  return (
    <div role="group" aria-label="Filters" className="grid grid-cols-2 gap-2">
      {fields.map((f) => (
        <Select
          key={f.key}
          value={value[f.key] ?? ANY}
          onValueChange={(v) => {
            const next = { ...value };
            if (v === ANY) delete next[f.key];
            else next[f.key] = v;
            onChange(next);
          }}
        >
          <SelectTrigger aria-label={f.label} className="w-full min-w-0">
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="max-h-72">
            <SelectItem value={ANY}>{f.label}: any</SelectItem>
            {f.options.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ))}
    </div>
  );
}

/** One line per mailbox whose replies do not arrive (PRD §9, Inbox error state). */
function SyncProblems({ mailboxes }: { mailboxes: Mailbox[] }) {
  const { href } = useWorkspace();
  const broken = mailboxes.filter(
    (m) => m.syncErrorCode || m.status === 'DISCONNECTED' || m.status === 'ERROR',
  );
  return broken.map((m) => (
    <div
      key={m.id}
      role="status"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-warning/40 bg-warning/10 px-4 py-2 text-sm"
    >
      <p className="min-w-0 flex-1 basis-56 break-words">
        <CircleAlert className="mr-1.5 inline size-4 text-warning-text" aria-hidden />
        {m.status === 'DISCONNECTED'
          ? `${m.emailAddress} is not connected, so new replies do not arrive.`
          : `Replies to ${m.emailAddress} may be late: the last sync failed. We retry automatically.`}
      </p>
      <Button asChild size="sm" variant="outline" className="min-h-11 sm:min-h-8">
        <Link href={href('integrations')}>
          {m.status === 'DISCONNECTED' ? 'Reconnect' : 'Check mailbox'}
        </Link>
      </Button>
    </div>
  ));
}
