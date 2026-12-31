'use client';

// What the bell opens (PRD NOT-01, ADR-0067): the list, and mark as read.
import { RelativeTime, useLocalDates } from '@/components/local-time';
import {
  NOTIFICATION_CATALOG,
  type NotificationItem,
  NotificationPageSchema,
  type NotificationType,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { cn } from '@lga/ui/lib/utils';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Bell,
  Coins,
  Globe,
  Loader2,
  type LucideIcon,
  Mail,
  MessageSquare,
  Search,
  Send,
  ShieldAlert,
  Upload,
} from 'lucide-react';
import Link from 'next/link';
import { createElement } from 'react';
import { toast } from 'sonner';
import { CardSkeleton, EmptyState, ErrorPanel } from '@/components/states';
import { api, toQuery } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';

import { useWorkspace } from '@/lib/workspace-context';
import { useKeys } from './unread-notifications';

const ICONS: Record<string, LucideIcon> = {
  reply: MessageSquare,
  campaign: Send,
  mailbox: Mail,
  workspace: ShieldAlert,
  credits: Coins,
  analysis: Globe,
  discovery: Search,
  import: Upload,
};

export function TypeIcon({ type }: { type: NotificationType }) {
  return createElement(ICONS[type.split('.')[0]!] ?? Bell, {
    className: 'mt-0.5 size-4 shrink-0 text-muted-foreground',
    role: 'img',
    'aria-label': NOTIFICATION_CATALOG[type].label,
  });
}

export function NotificationList({ unread, onClose }: { unread: number; onClose: () => void }) {
  const { base, href } = useWorkspace();
  const keys = useKeys();
  const qc = useQueryClient();
  const list = useInfiniteQuery({
    queryKey: keys.list,
    queryFn: ({ pageParam }) =>
      api(`${base}/notifications${toQuery({ cursor: pageParam })}`, NotificationPageSchema),
    initialPageParam: '',
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // Opening the bell always shows what is new.
    refetchOnMount: 'always',
  });
  const read = useMutation({
    mutationFn: (id: string | null) =>
      api(`${base}/notifications/${id ? `${id}/read` : 'read-all'}`, null, { method: 'POST' }),
    onError: (e) => toast.error(errorMessage(e)),
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: keys.list }),
        qc.invalidateQueries({ queryKey: keys.unread }),
      ]),
  });
  const rows = list.data?.pages.flatMap((p) => p.data) ?? [];
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
        <Button
          size="sm"
          variant="ghost"
          className="-ml-2 min-h-11 sm:min-h-8"
          disabled={unread === 0 || read.isPending}
          onClick={() => read.mutate(null)}
        >
          Mark all as read
        </Button>
        <Link
          href={href('settings?tab=profile#notifications')}
          onClick={onClose}
          className="inline-flex min-h-11 items-center text-sm underline underline-offset-4 sm:min-h-8"
        >
          Email settings
        </Link>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]">
        {list.isPending ? (
          <div className="p-4">
            <CardSkeleton />
          </div>
        ) : !list.data ? (
          <div className="p-4">
            <ErrorPanel error={list.error} onRetry={() => void list.refetch()} />
          </div>
        ) : rows.length === 0 ? (
          <div className="p-4">
            <EmptyState
              icon={Bell}
              title="Nothing yet"
              description="Replies, launch requests, paused campaigns and finished jobs appear here."
            />
          </div>
        ) : (
          <ul aria-label="Notifications" className="divide-y">
            {rows.map((n) => (
              <li key={n.id}>
                <Row
                  item={n}
                  onOpen={() => {
                    if (!n.readAt) read.mutate(n.id);
                    if (n.path) onClose();
                  }}
                />
              </li>
            ))}
          </ul>
        )}
        {list.hasNextPage && (
          <div className="p-4 text-center">
            <Button
              variant="outline"
              className="min-h-11 sm:min-h-9"
              disabled={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            >
              {list.isFetchingNextPage && <Loader2 className="animate-spin" aria-hidden />}
              Load more
            </Button>
          </div>
        )}
      </div>
    </>
  );
}

function Row({ item: n, onOpen }: { item: NotificationItem; onOpen: () => void }) {
  const { localDateTime } = useLocalDates();
  const { href } = useWorkspace();
  const inner = (
    <>
      <TypeIcon type={n.type} />
      <span className="min-w-0 flex-1">
        <span className={cn('block text-sm break-words', !n.readAt && 'font-medium')}>
          {n.title}
        </span>
        {n.body && (
          <span className="block text-sm break-words text-muted-foreground">{n.body}</span>
        )}
        <time
          dateTime={n.createdAt}
          title={localDateTime(n.createdAt)}
          className="block text-xs text-muted-foreground"
        >
          <RelativeTime iso={n.createdAt} />
        </time>
      </span>
      {!n.readAt && (
        <span className="mt-1.5 size-2 shrink-0 rounded-full bg-brand">
          <span className="sr-only">Unread</span>
        </span>
      )}
    </>
  );
  const row = 'flex w-full gap-3 px-4 py-3 text-left';
  if (n.path)
    return (
      <Link href={href(n.path)} onClick={onOpen} className={cn(row, 'hover:bg-muted')}>
        {inner}
      </Link>
    );
  // Nothing left to open: the only thing to do is mark it as read.
  return n.readAt ? (
    <div className={row}>{inner}</div>
  ) : (
    <button type="button" onClick={onOpen} className={cn(row, 'hover:bg-muted')}>
      {inner}
    </button>
  );
}
