'use client';

import { MeetingFormSchema } from '@lga/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { api, toQuery } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';

export type MeetingTarget = { conversationId: string } | { contactId: string };

export function useMeetingForm(target: MeetingTarget | null) {
  const { base, membership } = useWorkspace();
  return useQuery({
    queryKey: ['ws', membership.workspace.id, 'meeting-form', target],
    queryFn: () => api(`${base}/meetings/form${toQuery({ ...target })}`, MeetingFormSchema),
    enabled: target !== null,
  });
}

/** Everything a meeting changes: the thread, the lead, the campaign, the lists. */
export function useMeetingSaved() {
  const { membership } = useWorkspace();
  const qc = useQueryClient();
  const router = useRouter();
  return () => {
    void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
    router.refresh();
  };
}
