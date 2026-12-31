'use client';

// The platform audit log (SECURITY.md §12): who did what from the console or on the server.
import { LocalTime } from '@/components/local-time';
import {
  auditText,
  PLATFORM_AUDIT_ACTIONS,
  type PlatformAuditItem,
  PlatformAuditPageSchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Input } from '@lga/ui/components/input';
import { ScrollText } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { type Column, DataTable, LoadMore } from '@/components/data-table';
import { EmptyState, ErrorPanel, TableSkeleton } from '@/components/states';

import { reasonOf, useAdminList } from './admin-data';
import { Pick } from './workspaces';

const ANY = 'any';
const sentence = (action: string) => {
  const text = auditText(action);
  return text.charAt(0).toUpperCase() + text.slice(1);
};
const COLUMNS: Column<PlatformAuditItem>[] = [
  { key: 'at', header: 'When', cell: (r) => <LocalTime iso={r.at} time /> },
  { key: 'who', header: 'Who', cell: (r) => r.actor.name },
  { key: 'what', header: 'What', cell: (r) => sentence(r.action), mobile: 'title' },
  {
    key: 'workspace',
    header: 'Workspace',
    cell: (r) =>
      r.workspace === null ? (
        '—'
      ) : r.workspace.name === null ? (
        'Deleted workspace'
      ) : (
        <Link href={`/admin/workspaces/${r.workspace.id}`} className="hover:underline">
          {r.workspace.name}
        </Link>
      ),
  },
  {
    key: 'detail',
    header: 'Reason and details',
    cell: (r) => (
      <span className="block max-w-md whitespace-normal" title={r.requestId ?? undefined}>
        {r.detail ?? '—'}
      </span>
    ),
  },
];

export function PlatformAuditView() {
  const router = useRouter();
  const workspaceId = useSearchParams().get('workspaceId') ?? undefined;
  const [action, setAction] = useState(ANY);
  const [actor, setActor] = useState(ANY);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const set = (v: string) => (v === ANY || v === '' ? undefined : v);
  const list = useAdminList('audit-log', PlatformAuditPageSchema, {
    action: set(action),
    actorUserId: set(actor),
    workspaceId,
    from: set(from),
    to: set(to),
  });
  // Keep the names while another filter loads.
  const [admins, setAdmins] = useState<{ id: string; name: string }[]>([]);
  const loaded = list.data?.pages[0]?.admins;
  if (loaded && loaded !== admins) setAdmins(loaded);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Pick
          label="Action"
          value={action}
          onChange={setAction}
          options={[
            [ANY, 'Every action'],
            ...PLATFORM_AUDIT_ACTIONS.map((a): [string, string] => [a, sentence(a)]),
          ]}
          className="w-72"
        />
        <Pick
          label="Person"
          value={actor}
          onChange={setActor}
          options={[[ANY, 'Everyone'], ...admins.map((a): [string, string] => [a.id, a.name])]}
        />
        <Input
          type="date"
          aria-label="From"
          className="w-40"
          value={from}
          max={to || undefined}
          onChange={(e) => setFrom(e.target.value)}
        />
        <Input
          type="date"
          aria-label="To"
          className="w-40"
          value={to}
          min={from || undefined}
          onChange={(e) => setTo(e.target.value)}
        />
        {workspaceId && (
          <Button variant="outline" size="sm" onClick={() => router.replace('/admin/audit')}>
            One workspace only: show all
          </Button>
        )}
      </div>
      {list.isPending ? (
        <TableSkeleton columns={5} />
      ) : list.isError && list.rows.length === 0 ? (
        <ErrorPanel message={reasonOf(list.error)} onRetry={() => void list.refetch()} />
      ) : list.rows.length === 0 ? (
        <EmptyState
          icon={ScrollText}
          title="Nothing recorded for this choice"
          description="Changes from this console and from the server's command line appear here."
        />
      ) : (
        <DataTable
          columns={COLUMNS}
          rows={list.rows}
          caption="Platform audit log"
          footer={
            <LoadMore
              hasMore={list.hasNextPage}
              loading={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            />
          }
        />
      )}
    </div>
  );
}
