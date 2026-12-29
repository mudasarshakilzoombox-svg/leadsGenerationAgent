'use client';

import { UnreadCountSchema } from '@lga/contracts';
import { useQuery } from '@tanstack/react-query';
import { api } from './api/client';
import { useWorkspace } from './workspace-context';

/** Unread conversations for the navigation: from the server first, then polled (INB-01). */
export function useUnreadReplies(): number {
  const { base, membership, unreadReplies } = useWorkspace();
  const { data } = useQuery({
    queryKey: ['ws', membership.workspace.id, 'unread-replies'],
    queryFn: () => api(`${base}/conversations/unread-count`, UnreadCountSchema),
    initialData: { unread: unreadReplies },
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });
  return data.unread;
}
