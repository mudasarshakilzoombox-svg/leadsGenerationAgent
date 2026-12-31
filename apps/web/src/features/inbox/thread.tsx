'use client';

// One conversation (PRD INB-04): the messages, what each reply means, the actions and the answer.
import { LocalTime, useLocalDates } from '@/components/local-time';
import {
  type ConversationDetail,
  ConversationDetailSchema,
  MemberSummarySchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@lga/ui/components/dropdown-menu';
import { cn } from '@lga/ui/lib/utils';
import { useQuery } from '@tanstack/react-query';
import {
  AlarmClock,
  ArrowLeft,
  CalendarDays,
  Check,
  ChevronDown,
  ImageIcon,
  MailOpen,
  Paperclip,
  RotateCcw,
  UserRound,
} from 'lucide-react';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { SafeEmailFrame } from '@/components/email/SafeEmailFrame';
import { CardSkeleton, ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { formatDateTime } from '@/lib/format';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { LogMeetingButton, MeetingActions } from '../meetings/meeting-actions';
import { meetingWhen } from '../meetings/meeting-time';
import { useMeetingForm } from '../meetings/use-meeting';
import { NeedsReviewBadge, ReplyCard, ReplyCategoryBadge } from '../reply-card';
import { Composer, failureText, PendingReplies, reuseText } from './composer';
import { inboxShortcut, snoozeOptions, useConversationChange } from './conversation-state';
import { ConversationDetails } from './details';

type Message = ConversationDetail['messages'][number];

export function ThreadPane({
  id,
  images,
  onBack,
}: {
  id: string;
  /** The message whose remote images the reader asked for (`?images=`). */
  images: string | null;
  onBack: () => void;
}) {
  const { base, membership } = useWorkspace();
  const thread = useQuery({
    queryKey: ['ws', membership.workspace.id, 'conversation', id],
    queryFn: () => api(`${base}/conversations/${id}`, ConversationDetailSchema),
    refetchOnWindowFocus: true,
    refetchInterval: (q) =>
      q.state.data?.pendingReplies.some((r) => r.status === 'QUEUED') ? 1_500 : 60_000,
  });
  const { data } = thread;
  return (
    <div className="gap-4 xl:grid xl:grid-cols-[minmax(0,1fr)_220px]">
      <section
        aria-label="Conversation"
        // A full screen on phones, over the navigation; a column next to the list from `lg`.
        className="flex min-h-[60dvh] flex-col bg-card max-sm:fixed max-sm:inset-0 max-sm:z-45 max-sm:pb-[env(safe-area-inset-bottom)] sm:rounded-lg sm:border lg:h-[calc(100dvh-9rem)]"
      >
        <div className="flex items-center gap-2 border-b p-3">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex size-11 shrink-0 items-center justify-center rounded-md hover:bg-muted lg:hidden"
            aria-label="Back to conversations"
          >
            <ArrowLeft className="size-4" aria-hidden />
          </button>
          <div className="min-w-0 flex-1">
            <h2 className="truncate font-medium">{data?.subject ?? 'Conversation'}</h2>
            {data && (
              <p className="truncate text-xs text-muted-foreground">
                {data.contact?.fullName ?? data.contact?.email ?? 'Unknown sender'}
              </p>
            )}
          </div>
          {data?.needsReview ? (
            <NeedsReviewBadge />
          ) : (
            data?.category && <ReplyCategoryBadge category={data.category} />
          )}
        </div>
        {thread.isPending ? (
          <div className="p-4">
            <CardSkeleton />
          </div>
        ) : !data ? (
          <div className="p-4">
            <ErrorPanel error={thread.error} onRetry={() => void thread.refetch()} />
          </div>
        ) : (
          <Thread data={data} images={images} onBack={onBack} />
        )}
      </section>
      {data && (
        <aside
          aria-label="Contact and campaign"
          className="hidden rounded-lg border bg-card p-4 xl:block xl:[&_dl]:grid-cols-1"
        >
          <ConversationDetails data={data} />
        </aside>
      )}
    </div>
  );
}

function Thread({
  data,
  images,
  onBack,
}: {
  data: ConversationDetail;
  images: string | null;
  onBack: () => void;
}) {
  const canReply = useCan('inbox.reply');
  const change = useConversationChange(data.id);
  const box = useRef<HTMLTextAreaElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<'assign' | 'snooze' | null>(null);
  /** Remounts the composer with the text that was put back. */
  const [reused, setReused] = useState(0);

  // Opening it is reading it. Once: "Mark unread" has to stay.
  const read = useRef(false);
  const { mutate } = change;
  const markRead = canReply && data.isUnread;
  useEffect(() => {
    if (read.current) return;
    read.current = true;
    if (markRead) mutate({ shown: { isUnread: false }, body: { isUnread: false } });
  }, [markRead, mutate]);

  // The newest message is at the bottom.
  const count = data.messages.length + data.pendingReplies.length;
  useEffect(() => {
    const el = messages.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [count]);

  // Said once, when a reply on its way became a message of the thread.
  const sending = data.pendingReplies.filter((r) => r.status === 'QUEUED').length;
  const failed = data.pendingReplies.filter((r) => r.status !== 'QUEUED').length;
  const before = useRef({ sending, failed });
  useEffect(() => {
    if (before.current.sending > sending && before.current.failed >= failed)
      toast.success('Reply sent.');
    before.current = { sending, failed };
  }, [sending, failed]);

  const closed = data.status === 'CLOSED';
  const finish = () => {
    mutate(
      closed
        ? { shown: { status: 'OPEN' }, body: { status: 'OPEN' }, done: 'Back in the inbox.' }
        : {
            shown: {
              status: 'CLOSED',
              isUnread: false,
              respondTaskId: null,
              needsReview: false,
              snoozedUntil: null,
            },
            body: { status: 'CLOSED' },
            done: 'Marked as done.',
          },
    );
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = inboxShortcut(e);
      if (!action || action === 'next' || action === 'previous') return;
      if (action === 'escape') {
        if (document.activeElement === box.current) box.current?.blur();
        else if (!menu) onBack();
        return;
      }
      if (!canReply) return;
      e.preventDefault();
      if (action === 'reply') box.current?.focus();
      else if (action === 'done') finish();
      else setMenu(action);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const answered = data.messages.findLast((m) => m.sentBy !== null)?.at ?? '';
  // Old failures are over once a later reply went out.
  const pending = data.pendingReplies
    .filter((r) => r.status === 'QUEUED' || r.createdAt > answered)
    .reverse();

  return (
    <>
      {canReply && (
        <div
          role="toolbar"
          aria-label="Conversation actions"
          className="flex gap-2 border-b px-3 py-2 max-sm:overflow-x-auto sm:flex-wrap max-sm:[&>*]:shrink-0"
        >
          <Button size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={finish}>
            {closed ? <RotateCcw aria-hidden /> : <Check aria-hidden />}
            {closed ? 'Reopen' : 'Mark done'}
          </Button>
          <SnoozeMenu
            data={data}
            open={menu === 'snooze'}
            onOpenChange={(o) => setMenu(o ? 'snooze' : null)}
            onPick={(until) =>
              mutate({
                shown: { snoozedUntil: until?.toISOString() ?? null },
                body: { snoozedUntil: until?.toISOString() ?? null },
                done: until
                  ? `Snoozed until ${formatDateTime(until.toISOString())}.`
                  : 'Back in the inbox.',
              })
            }
          />
          <AssignMenu
            data={data}
            open={menu === 'assign'}
            onOpenChange={(o) => setMenu(o ? 'assign' : null)}
            onPick={(who) =>
              mutate({
                shown: { assignee: who },
                assignTo: who?.userId ?? null,
                done: who ? `Assigned to ${who.name}.` : 'Nobody is assigned now.',
              })
            }
          />
          {data.contact && (
            <LogMeetingButton
              target={{ conversationId: data.id }}
              size="sm"
              variant="outline"
              className="min-h-11 sm:min-h-8"
            />
          )}
          {!data.isUnread && (
            <Button
              size="sm"
              variant="ghost"
              title="Mark unread"
              className="min-h-11 sm:min-h-8"
              onClick={() => mutate({ shown: { isUnread: true }, body: { isUnread: true } })}
            >
              <MailOpen aria-hidden /> <span className="sm:sr-only">Mark unread</span>
            </Button>
          )}
        </div>
      )}
      {data.contact && <PlannedMeetings conversationId={data.id} />}
      <details className="border-b px-3 py-2 text-sm xl:hidden">
        <summary className="flex min-h-11 cursor-pointer items-center sm:min-h-8">
          Contact and campaign
        </summary>
        <div className="py-2">
          <ConversationDetails data={data} />
        </div>
      </details>
      {/* Focusable, so the keyboard can scroll a long thread. */}
      <div
        ref={messages}
        role="group"
        aria-label="Messages"
        tabIndex={0}
        className="min-h-0 flex-1 overflow-y-auto p-4"
      >
        <ol className="space-y-4">
          {data.messages.map((m) => (
            <li key={m.id}>
              <MessageBubble conversationId={data.id} message={m} images={images === m.id} />
              {m.classification && (
                <ReplyCard
                  conversationId={data.id}
                  messageId={m.id}
                  classification={m.classification}
                />
              )}
            </li>
          ))}
          <PendingReplies
            replies={pending}
            onReuse={
              canReply && data.replyTo && !data.replyBlock
                ? (text) => {
                    reuseText(data.id, data.replyTo!.messageId, text);
                    setReused((n) => n + 1);
                  }
                : null
            }
          />
        </ol>
      </div>
      <Composer key={reused} data={data} boxRef={box} />
    </>
  );
}

/** Meetings with this person that are still ahead (MTG-02). */
function PlannedMeetings({ conversationId }: { conversationId: string }) {
  const canManage = useCan('meetings.manage');
  const { data } = useMeetingForm(canManage ? { conversationId } : null);
  if (!data || data.meetings.length === 0) return null;
  return (
    <ul aria-label="Planned meetings" className="border-b bg-brand-soft/50 px-3 py-1">
      {data.meetings.map((m) => (
        <li key={m.id} className="flex flex-wrap items-center gap-x-3 text-sm">
          <CalendarDays className="size-4 shrink-0 text-brand" aria-hidden />
          <span className="min-w-0 flex-1 py-1.5">Meeting on {meetingWhen(m)}</span>
          <MeetingActions meeting={m} />
        </li>
      ))}
    </ul>
  );
}

function MessageBubble({
  conversationId,
  message: m,
  images,
}: {
  conversationId: string;
  message: Message;
  images: boolean;
}) {
  const { base, membership } = useWorkspace();
  const pathname = usePathname();
  const inbound = m.direction === 'INBOUND';
  // The formatted view of a reply, but plain text on phones (01-frontend §10).
  const [formatted, setFormatted] = useState(
    () => images || (inbound && Boolean(window.matchMedia?.('(min-width: 640px)').matches)),
  );
  // Only this message's body with its image addresses; never kept with the thread.
  const withImages = useQuery({
    queryKey: ['ws', membership.workspace.id, 'conversation-images', conversationId],
    queryFn: () =>
      api(`${base}/conversations/${conversationId}?images=1`, ConversationDetailSchema),
    enabled: images,
  });
  const html =
    (images && withImages.data?.messages.find((x) => x.id === m.id)?.bodyHtml) || m.bodyHtml;
  const shown = images && Boolean(withImages.data);
  const sender = m.sentBy
    ? `${m.sentBy} (${m.fromEmail ?? ''})`
    : (m.fromEmail ?? 'Address removed');

  return (
    <div
      className={cn(
        'max-w-[85%] rounded-lg border p-3',
        inbound ? 'bg-background' : 'ml-auto bg-muted/50',
        html && formatted && 'max-w-full',
      )}
    >
      <p className="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="break-all">{sender}</span>
        <span>
          <LocalTime iso={m.at} time />
        </span>
      </p>
      {html && formatted ? (
        <SafeEmailFrame html={html} images={shown} title={`Message from ${sender}`} />
      ) : (
        // Plain text from an untrusted sender: rendered escaped, never as HTML.
        <p className="text-sm break-words whitespace-pre-wrap">
          {m.bodyText ?? '(no text content)'}
        </p>
      )}
      {m.bodyHtml && (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="min-h-11 text-muted-foreground sm:min-h-8"
            onClick={() => setFormatted(!formatted)}
          >
            {formatted ? 'Show as text' : 'Show formatted'}
          </Button>
          {formatted && m.hasHiddenImages && !shown && (
            <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {/* A page load, because this page's own policy blocks remote images. */}
              <Button asChild size="sm" variant="outline" className="min-h-11 sm:min-h-8">
                <a href={`${pathname}?c=${conversationId}&images=${m.id}`}>
                  <ImageIcon aria-hidden /> Show images
                </a>
              </Button>
              The sender may see that you opened this email.
            </span>
          )}
        </div>
      )}
      {m.attachments.length > 0 && (
        <ul aria-label="Attachments" className="mt-2 space-y-1 text-xs text-muted-foreground">
          {m.attachments.map((a, i) => (
            <li key={`${i}-${a.name}`} className="break-all">
              <Paperclip className="mr-1 inline size-3.5" aria-hidden />
              {a.name} ({Math.max(1, Math.round(a.size / 1024))} KB). Open it in your mailbox.
            </li>
          ))}
        </ul>
      )}
      {m.failure && (
        <p role="status" className="mt-2 text-xs text-destructive-text">
          Not delivered: {failureText(m.failure)}.
        </p>
      )}
    </div>
  );
}

interface MenuProps {
  data: ConversationDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}
const item = 'min-h-11 sm:min-h-8';

function SnoozeMenu({
  data,
  open,
  onOpenChange,
  onPick,
}: MenuProps & { onPick: (until: Date | null) => void }) {
  const { localDateTime } = useLocalDates();
  const snoozed = data.snoozedUntil !== null;
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="outline" className="min-h-11 sm:min-h-8">
          <AlarmClock aria-hidden />
          {data.snoozedUntil ? `Until ${localDateTime(data.snoozedUntil)}` : 'Snooze'}
          <ChevronDown aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {snoozed && (
          <DropdownMenuItem className={item} onSelect={() => onPick(null)}>
            Bring back now
          </DropdownMenuItem>
        )}
        {(open ? snoozeOptions(new Date()) : []).map((o) => (
          <DropdownMenuItem key={o.label} className={item} onSelect={() => onPick(o.until)}>
            {o.label}
            <span className="ml-auto pl-4 text-xs text-muted-foreground">
              <LocalTime iso={o.until.toISOString()} time />
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AssignMenu({
  data,
  open,
  onOpenChange,
  onPick,
}: MenuProps & { onPick: (who: { userId: string; name: string } | null) => void }) {
  const { base, membership, user } = useWorkspace();
  const canAssign = useCan('inbox.assign');
  const members = useQuery({
    queryKey: ['ws', membership.workspace.id, 'members'],
    queryFn: () => api(`${base}/members`, z.object({ data: z.array(MemberSummarySchema) })),
    enabled: open && canAssign,
  });
  if (!canAssign) return null;
  const people = (members.data?.data ?? [])
    .filter((m) => m.roleKey !== 'READ_ONLY')
    .sort((a, b) => Number(b.userId === user.id) - Number(a.userId === user.id));
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="outline" className="max-w-full min-h-11 sm:min-h-8">
          <UserRound aria-hidden />
          <span className="truncate">{data.assignee?.name ?? 'Assign'}</span>
          <ChevronDown aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {members.isPending && (
          <DropdownMenuItem disabled className={item}>
            Loading your team…
          </DropdownMenuItem>
        )}
        {members.isError && (
          <DropdownMenuItem disabled className={item}>
            Your team could not be loaded.
          </DropdownMenuItem>
        )}
        {people.map((m) => (
          <DropdownMenuItem
            key={m.userId}
            className={item}
            onSelect={() => onPick({ userId: m.userId, name: m.name ?? m.email })}
          >
            {m.userId === user.id ? 'Me' : (m.name ?? m.email)}
            {m.userId === data.assignee?.userId && (
              <Check className="ml-auto" aria-label="Assigned" />
            )}
          </DropdownMenuItem>
        ))}
        {data.assignee && (
          <DropdownMenuItem className={item} onSelect={() => onPick(null)}>
            Nobody
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
