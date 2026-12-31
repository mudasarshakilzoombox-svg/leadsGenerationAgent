'use client';

// Support access from the console (PRD SA-05, ADR-0071): start, the list of visits, end one.
import { LocalTime } from '@/components/local-time';
import {
  ActiveSupportSchema,
  type AdminWorkspaceDetail,
  SUPPORT_RULES,
  type SupportSession,
  SupportSessionPageSchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { useQueryClient } from '@tanstack/react-query';
import { Eye } from 'lucide-react';
import Link from 'next/link';
import { toast } from 'sonner';
import { z } from 'zod';
import { type Column, DataTable, LoadMore } from '@/components/data-table';
import { StatusBadge } from '@/components/data';
import { EmptyState, ErrorPanel, TableSkeleton } from '@/components/states';
import { api } from '@/lib/api/client';

import { hardNavigate } from '@/lib/navigate';
import { ActionDialog } from './action-dialog';
import { reasonOf, useAdminList } from './admin-data';
import { useAdminAction } from './use-admin-action';

export function StartSupportDialog({
  ws,
  ...dialog
}: {
  ws: Pick<AdminWorkspaceDetail, 'id' | 'name'>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <ActionDialog
      {...dialog}
      title={`Open ${ws.name} for support`}
      description={
        <>
          <p>
            You see what a Read-only member sees, plus billing and the audit log, for{' '}
            {SUPPORT_RULES.sessionMinutes} minutes. Exports and data requests stay closed.
          </p>
          <p>The Owner is told now, in the app and by email. Your name is not shown.</p>
        </>
      }
      submitLabel="Open workspace"
      minReason={10}
      reasonHint="The customer reads this. Say what you are looking into."
      onSubmit={async (reason) => {
        const res = await api(
          '/admin/impersonations',
          z.object({ support: ActiveSupportSchema, workspaceSlug: z.string() }),
          { method: 'POST', body: { workspaceId: ws.id, reason } },
        );
        // A full load: nothing of the admin's own workspaces stays in memory.
        hardNavigate(`/${res.workspaceSlug}`);
      }}
    />
  );
}

const END: Record<NonNullable<SupportSession['endReason']>, string> = {
  ENDED: 'Ended',
  EXPIRED: 'Time was up',
  REPLACED: 'Another one started',
  SIGNED_OUT: 'Signed out',
};

const columns = (end: (id: string) => void): Column<SupportSession>[] => [
  {
    key: 'workspace',
    header: 'Workspace',
    cell: (s) => (
      <Link href={`/admin/workspaces/${s.workspaceId}`} className="hover:underline">
        {s.workspaceName}
      </Link>
    ),
    mobile: 'title',
  },
  { key: 'who', header: 'Who', cell: (s) => s.adminName },
  {
    key: 'reason',
    header: 'Reason',
    cell: (s) => <span className="block max-w-96 whitespace-normal">{s.reason}</span>,
  },
  { key: 'started', header: 'Started', cell: (s) => <LocalTime iso={s.startedAt} time /> },
  {
    key: 'state',
    header: 'State',
    cell: (s) =>
      s.endedAt ? (
        <span>
          {s.endReason ? END[s.endReason] : 'Ended'}{' '}
          <LocalTime iso={s.endedAt} time className="text-muted-foreground" />
        </span>
      ) : (
        <span className="flex items-center gap-2">
          <StatusBadge status="WARNING" label={s.writeUntil ? 'Open, with changes' : 'Open'} />
          <Button size="sm" variant="outline" onClick={() => end(s.id)}>
            End
          </Button>
        </span>
      ),
  },
];

export function SupportSessionsView() {
  const list = useAdminList('impersonations', SupportSessionPageSchema, {});
  const queryClient = useQueryClient();
  const { run, dialog } = useAdminAction();
  const end = (id: string) =>
    void run(async () => {
      await api(`/admin/impersonations/${id}`, null, { method: 'DELETE' });
      toast.success('Support access ended.');
      await queryClient.invalidateQueries({ queryKey: ['admin', 'impersonations'] });
    });
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        To start, open a{' '}
        <Link href="/admin/workspaces" className="font-medium text-foreground underline">
          workspace
        </Link>{' '}
        and choose “Open for support”.
      </p>
      {list.isPending ? (
        <TableSkeleton columns={5} />
      ) : list.isError && list.rows.length === 0 ? (
        <ErrorPanel message={reasonOf(list.error)} onRetry={() => void list.refetch()} />
      ) : list.rows.length === 0 ? (
        <EmptyState
          icon={Eye}
          title="Nobody has used support access"
          description="Each visit is listed here with its reason, start and end."
        />
      ) : (
        <DataTable
          columns={columns(end)}
          rows={list.rows}
          caption="Support access"
          footer={
            <LoadMore
              hasMore={list.hasNextPage}
              loading={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            />
          }
        />
      )}
      {dialog}
    </div>
  );
}
