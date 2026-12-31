'use client';

import { lazyDialog } from '@/components/lazy-dialog';
import { type DsarItem, DsarItemSchema, type DsarView, dsarDueState } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { useQueryClient } from '@tanstack/react-query';
import { FileLock2, Plus } from 'lucide-react';
import { useState } from 'react';
import { type Column, DataTable, LoadMore } from '@/components/data-table';
import { FilterPills } from '@/components/data';
import { LocalTime } from '@/components/local-time';
import { EmptyState, ErrorPanel, TableSkeleton } from '@/components/states';
import { useWorkspaceList } from '@/lib/use-list';
import { useWorkspace } from '@/lib/workspace-context';
import { AddressCell, DSAR_TYPE_LABEL, DueBadge, DsarStatusBadge } from './dsar-parts';

const LogRequestDialog = lazyDialog(() => import('./dsar-log').then((m) => m.LogRequestDialog));

// ------------------------------------------------------------------ list (Compliance tab)

const VIEW_OPTIONS: { value: DsarView; label: string }[] = [
  { value: 'open', label: 'Open' },
  { value: 'completed', label: 'Completed' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'all', label: 'All' },
];

export function DataRequestsTab() {
  const { href, membership } = useWorkspace();
  const queryClient = useQueryClient();
  const [view, setView] = useState<DsarView>('open');
  const [logging, setLogging] = useState(false);
  const list = useWorkspaceList('dsar-requests', DsarItemSchema, { view });
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ['ws', membership.workspace.id, 'dsar-requests'] });

  const columns: Column<DsarItem>[] = [
    {
      key: 'email',
      header: 'Email address',
      mobile: 'title',
      cell: (r) => <AddressCell email={r.email} />,
    },
    {
      key: 'type',
      header: 'Type',
      mobile: 'subtitle',
      cell: (r) => DSAR_TYPE_LABEL[r.type],
    },
    {
      key: 'received',
      header: 'Received',
      priority: 2,
      cell: (r) => <LocalTime iso={r.receivedAt} className="text-muted-foreground" />,
    },
    {
      key: 'due',
      header: 'Due',
      mobile: 'meta',
      cell: (r) =>
        dsarDueState(r, new Date()).kind === 'closed' ? (
          <span className="text-muted-foreground">—</span>
        ) : (
          <DueBadge request={r} />
        ),
    },
    {
      key: 'status',
      header: 'Status',
      mobile: 'meta',
      cell: (r) => <DsarStatusBadge status={r.status} />,
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <FilterPills<DsarView>
          label="Show"
          options={VIEW_OPTIONS}
          value={view}
          onChange={(v) => v && setView(v)}
        />
        <Button onClick={() => setLogging(true)} className="min-h-11 sm:min-h-9">
          <Plus aria-hidden /> Log request
        </Button>
      </div>

      {list.isPending ? (
        <TableSkeleton rows={4} columns={5} />
      ) : list.isError ? (
        <ErrorPanel error={list.error} onRetry={() => void list.refetch()} />
      ) : list.rows.length === 0 ? (
        view === 'open' ? (
          <EmptyState
            icon={FileLock2}
            title="No open data requests"
            description="When someone asks for a copy of their data, its deletion or to stop being contacted, log it here. Each request must be answered within 30 days."
            action={<Button onClick={() => setLogging(true)}>Log a request</Button>}
          />
        ) : (
          <EmptyState
            icon={FileLock2}
            title="Nothing here yet"
            description="Requests appear here once they are handled."
            action={
              <Button variant="outline" onClick={() => setView('open')}>
                Show open requests
              </Button>
            }
          />
        )
      ) : (
        <DataTable
          columns={columns}
          rows={list.rows}
          href={(r) => href(`settings/compliance/requests/${r.id}`)}
          caption="Data requests"
          footer={
            <LoadMore
              hasMore={list.hasNextPage}
              loading={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            />
          }
        />
      )}

      <LogRequestDialog open={logging} onOpenChange={setLogging} onLogged={() => refresh()} />
    </div>
  );
}
