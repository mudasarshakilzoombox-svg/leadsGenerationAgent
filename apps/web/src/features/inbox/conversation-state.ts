'use client';

// Changes to a conversation: read, done, snoozed, assigned (INB-04 AC3). Shown at once and taken
// back when the server says no (01-frontend §5). Sending and suggestions are never optimistic.
import {
  type ConversationDetail,
  ConversationDetailSchema,
  type ConversationItem,
  type UpdateConversationRequest,
} from '@lga/contracts';
import { type InfiniteData, useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';

type Lists = InfiniteData<{ data: ConversationItem[]; nextCursor: string | null }>;

interface Change {
  /** What the person sees right away. */
  shown: Partial<ConversationItem>;
  body?: UpdateConversationRequest;
  assignTo?: string | null;
  /** The toast; none for small things like "read". */
  done?: string;
}

export function useConversationChange(id: string) {
  const { base, membership } = useWorkspace();
  const qc = useQueryClient();
  const root = ['ws', membership.workspace.id];
  const detailKey = [...root, 'conversation', id];
  const listKey = [...root, 'conversations'];
  return useMutation({
    mutationFn: ({ body, assignTo }: Change) =>
      body
        ? api(`${base}/conversations/${id}`, ConversationDetailSchema, { method: 'PATCH', body })
        : api(`${base}/conversations/${id}/assignee`, ConversationDetailSchema, {
            method: 'PUT',
            body: { userId: assignTo ?? null },
          }),
    onMutate: async ({ shown }) => {
      await Promise.all([
        qc.cancelQueries({ queryKey: detailKey }),
        qc.cancelQueries({ queryKey: listKey }),
      ]);
      const before = {
        detail: qc.getQueryData<ConversationDetail>(detailKey),
        lists: qc.getQueriesData<Lists>({ queryKey: listKey }),
      };
      qc.setQueryData<ConversationDetail>(detailKey, (d) => (d ? { ...d, ...shown } : d));
      qc.setQueriesData<Lists>({ queryKey: listKey }, (lists) =>
        lists
          ? {
              ...lists,
              pages: lists.pages.map((p) => ({
                ...p,
                data: p.data.map((c) => (c.id === id ? { ...c, ...shown } : c)),
              })),
            }
          : lists,
      );
      return before;
    },
    onError: (error, _change, before) => {
      if (before?.detail) qc.setQueryData(detailKey, before.detail);
      for (const [key, data] of before?.lists ?? []) qc.setQueryData(key, data);
      toast.error(errorMessage(error));
    },
    onSuccess: (next, { done }) => {
      qc.setQueryData(detailKey, next);
      if (done) toast.success(done);
    },
    onSettled: () =>
      qc.invalidateQueries({
        queryKey: root,
        predicate: (q) => ['conversations', 'unread-replies'].includes(String(q.queryKey[2])),
      }),
  });
}

/** Keys of the inbox; ignored while typing, in a dialog and in an open menu. */
export function inboxShortcut(
  e: Pick<KeyboardEvent, 'key' | 'target' | 'metaKey' | 'ctrlKey' | 'altKey'>,
) {
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  const t = e.target as HTMLElement | null;
  if (t?.closest?.('[role="dialog"],[role="menu"],[role="listbox"]')) return null;
  if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName)))
    return e.key === 'Escape' ? 'escape' : null;
  switch (e.key.toLowerCase()) {
    case 'j':
      return 'next';
    case 'k':
      return 'previous';
    case 'r':
      return 'reply';
    case 'a':
      return 'assign';
    case 's':
      return 'snooze';
    case 'e':
      return 'done';
    case 'escape':
      return 'escape';
    default:
      return null;
  }
}

/** Snooze choices in the reader's own time zone. */
export function snoozeOptions(now: Date): { label: string; until: Date }[] {
  const morning = (days: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    d.setHours(9, 0, 0, 0);
    return d;
  };
  // Monday = 1; on a Monday, the next one.
  const toMonday = (8 - now.getDay()) % 7 || 7;
  return [
    { label: 'In 3 hours', until: new Date(now.getTime() + 3 * 3_600_000) },
    { label: 'Tomorrow morning', until: morning(1) },
    { label: 'In 3 days', until: morning(3) },
    { label: 'Next Monday', until: morning(toMonday) },
  ];
}
