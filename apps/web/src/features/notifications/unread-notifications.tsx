'use client';

// The notification bell (PRD NOT-01, ADR-0067): unread count, the list and mark as read. One
// sheet for every size; it fills the screen on phones.
import { UnreadCountSchema } from '@lga/contracts';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';

export function useKeys() {
  const { membership } = useWorkspace();
  const root = ['ws', membership.workspace.id];
  return { list: [...root, 'notifications'], unread: [...root, 'unread-notifications'] };
}

export function useUnreadNotifications(): number {
  const { base } = useWorkspace();
  const keys = useKeys();
  const { data } = useQuery({
    queryKey: keys.unread,
    queryFn: () => api(`${base}/notifications/unread-count`, UnreadCountSchema),
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });
  return data?.unread ?? 0;
}
