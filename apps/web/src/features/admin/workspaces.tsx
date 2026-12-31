'use client';

// Workspace directory and the standing list (PRD SA-01, SA-02). Names and numbers only.
import { RelativeTime } from '@/components/local-time';
import {
  type AdminWorkspace,
  AdminWorkspacePageSchema,
  type ADMIN_WORKSPACE_SORTS,
  PLAN_KEYS,
} from '@lga/contracts';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { Building2, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { type Column, DataTable, LoadMore } from '@/components/data-table';
import { SearchInput, StatusBadge } from '@/components/data';
import { EmptyState, ErrorPanel, TableSkeleton } from '@/components/states';
import { formatCredits } from '@/features/credit-balance';
import { formatCount, formatPercent, humanize } from '@/lib/format';
import { reasonOf, useAdminList } from './admin-data';

const rate = (value: number | null, count: number) =>
  value === null ? '—' : `${formatPercent(value)} (${formatCount(count)})`;

const name: Column<AdminWorkspace> = {
  key: 'name',
  header: 'Workspace',
  cell: (w) => w.name,
  mobile: 'title',
};
const standing: Column<AdminWorkspace> = {
  key: 'standing',
  header: 'Standing',
  cell: (w) => <StatusBadge status={w.standing} />,
};
const sending: Column<AdminWorkspace>[] = [
  { key: 'sends', header: 'Sent, 7 days', align: 'right', cell: (w) => formatCount(w.sends7d) },
  {
    key: 'bounces',
    header: 'Hard bounces',
    align: 'right',
    cell: (w) => rate(w.bounceRate, w.hardBounces7d),
  },
  {
    key: 'unsubscribes',
    header: 'Unsubscribes',
    align: 'right',
    cell: (w) => rate(w.unsubscribeRate, w.unsubscribes7d),
  },
];
const DIRECTORY: Column<AdminWorkspace>[] = [
  name,
  {
    key: 'plan',
    header: 'Plan',
    cell: (w) => (
      <span className="flex items-center gap-2">
        {humanize(w.planKey)} <StatusBadge status={w.status} />
      </span>
    ),
  },
  standing,
  { key: 'members', header: 'People', align: 'right', cell: (w) => formatCount(w.members) },
  { key: 'contacts', header: 'Contacts', align: 'right', cell: (w) => formatCount(w.contacts) },
  ...sending,
  {
    key: 'credits',
    header: 'Credits',
    align: 'right',
    cell: (w) => formatCredits(w.creditsAvailable),
  },
  {
    key: 'activity',
    header: 'Last activity',
    cell: (w) => <RelativeTime iso={w.lastActivityAt} />,
  },
];
const STANDING: Column<AdminWorkspace>[] = [
  name,
  standing,
  {
    key: 'reason',
    header: 'Reason',
    cell: (w) => <span className="block max-w-80 truncate">{w.standingReason ?? '—'}</span>,
  },
  ...sending,
];

const SORTS: Record<(typeof ADMIN_WORKSPACE_SORTS)[number], string> = {
  newest: 'Newest first',
  name: 'Name',
  sends: 'Most sent',
  bounces: 'Most bounces',
  activity: 'Last activity',
};
const STATUSES = ['TRIALING', 'ACTIVE', 'PAST_DUE', 'READ_ONLY', 'PENDING_DELETION'] as const;
const ANY = 'any';

export function Pick({
  label,
  value,
  onChange,
  options,
  className = 'w-44',
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: [string, string][];
  className?: string;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} className={className}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map(([v, text]) => (
          <SelectItem key={v} value={v}>
            {text}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function WorkspacesView({ flagged = false }: { flagged?: boolean }) {
  const [q, setQ] = useState('');
  const [plan, setPlan] = useState(ANY);
  const [status, setStatus] = useState(ANY);
  const [sort, setSort] = useState<string>(flagged ? 'bounces' : 'newest');
  const set = (v: string) => (v === ANY ? undefined : v);
  const list = useAdminList('workspaces', AdminWorkspacePageSchema, {
    q: q || undefined,
    plan: set(plan),
    status: set(status),
    flagged: flagged ? '1' : undefined,
    sort,
  });
  const filtered = Boolean(q) || plan !== ANY || status !== ANY;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <SearchInput value={q} onChange={setQ} placeholder="Search by name or id" />
        {!flagged && (
          <>
            <Pick
              label="Plan"
              value={plan}
              onChange={setPlan}
              options={[
                [ANY, 'Every plan'],
                ...PLAN_KEYS.map((k): [string, string] => [k, humanize(k)]),
              ]}
            />
            <Pick
              label="Status"
              value={status}
              onChange={setStatus}
              options={[
                [ANY, 'Every status'],
                ...STATUSES.map((s): [string, string] => [s, humanize(s)]),
              ]}
            />
          </>
        )}
        <Pick label="Sort" value={sort} onChange={setSort} options={Object.entries(SORTS)} />
      </div>
      {list.isPending ? (
        <TableSkeleton />
      ) : list.isError && list.rows.length === 0 ? (
        <ErrorPanel message={reasonOf(list.error)} onRetry={() => void list.refetch()} />
      ) : list.rows.length === 0 ? (
        filtered ? (
          <EmptyState
            icon={Building2}
            title="No workspace matches"
            description="Try another name, or clear the filters."
          />
        ) : flagged ? (
          <EmptyState
            icon={ShieldCheck}
            title="Every workspace is in good standing"
            description="A workspace is flagged each day when more than 5% of its emails hard-bounce or more than 1% unsubscribe in 7 days. To change a standing by hand, open the workspace."
          />
        ) : (
          <EmptyState
            icon={Building2}
            title="No workspaces yet"
            description="They appear here as soon as someone signs up."
          />
        )
      ) : (
        <DataTable
          columns={flagged ? STANDING : DIRECTORY}
          rows={list.rows}
          href={(w) => `/admin/workspaces/${w.id}`}
          caption={flagged ? 'Flagged workspaces' : 'Workspaces'}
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
