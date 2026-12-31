'use client';

import { type AssignableRole, InvitationSummarySchema, MemberSummarySchema } from '@lga/contracts';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { api } from '@/lib/api/client';
import { useCan, useWorkspace } from '@/lib/workspace-context';

export const list = <T extends z.ZodType>(item: T) => z.object({ data: z.array(item) });
export const ROLE_HELP: Record<AssignableRole, string> = {
  ADMIN: 'Manages members, integrations, compliance and approvals',
  MEMBER: 'Builds and runs campaigns; launches may need approval',
  READ_ONLY: 'Views workspace data and analytics only',
};

// ------------------------------------------------------------------ team

export function useTeam() {
  const { base, membership } = useWorkspace();
  const canManage = useCan('members.manage');
  const ws = membership.workspace.id;
  const members = useQuery({
    queryKey: ['ws', ws, 'members'],
    queryFn: () => api(`${base}/members`, list(MemberSummarySchema)),
  });
  const invitations = useQuery({
    queryKey: ['ws', ws, 'invitations'],
    queryFn: () => api(`${base}/invitations`, list(InvitationSummarySchema)),
    enabled: canManage,
  });
  return { members, invitations, canManage, ws };
}
