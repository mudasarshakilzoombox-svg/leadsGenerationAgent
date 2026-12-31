'use client';

import { MemberSummarySchema } from '@lga/contracts';
import { useQuery } from '@tanstack/react-query';
import { use } from 'react';
import { z } from 'zod';
import { api } from '@/lib/api/client';
import { WorkspaceContext } from '@/lib/workspace-context';

const MembersSchema = z.object({ data: z.array(MemberSummarySchema) });

/** Who can change the viewer's role (PRD §9.1 "Error: permission"). Nothing outside a workspace. */
export function WorkspaceAdmins() {
  const workspace = use(WorkspaceContext);
  const { data } = useQuery({
    queryKey: ['ws', workspace?.membership.workspace.id, 'admins'],
    queryFn: async () => (await api(`${workspace!.base}/members`, MembersSchema)).data,
    enabled: workspace !== null,
    staleTime: 5 * 60_000,
  });
  const admins = (data ?? []).filter((m) => m.roleKey === 'OWNER' || m.roleKey === 'ADMIN');
  if (admins.length === 0) return null;
  return (
    <ul aria-label="Owners and Admins" className="space-y-1 text-sm">
      {admins.map((m) => (
        <li key={m.id} className="break-words">
          <span className="font-medium">{m.name ?? m.email}</span>{' '}
          <span className="text-muted-foreground">
            ({m.roleKey === 'OWNER' ? 'Owner' : 'Admin'}) ·{' '}
            <a className="underline underline-offset-4" href={`mailto:${m.email}`}>
              {m.email}
            </a>
          </span>
        </li>
      ))}
    </ul>
  );
}
