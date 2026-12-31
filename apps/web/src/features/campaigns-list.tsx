'use client';

import { LocalTime } from '@/components/local-time';
import {
  CAMPAIGN_PAUSE_REASON_LABELS,
  type CampaignItem,
  CampaignItemSchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Plus, Send } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { type Column, DataTable, LoadMore } from '@/components/data-table';
import { FilterPills, PageHeader, SearchInput, StatusBadge } from '@/components/data';
import { EmptyState, ErrorPanel, TableSkeleton } from '@/components/states';

import { useWorkspaceList } from '@/lib/use-list';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { pauseReason } from './pause-reason';

type Initial<T> = { data: T[]; nextCursor: string | null };
type CampaignStatusFilter = '' | 'DRAFT' | 'PENDING_APPROVAL' | 'ACTIVE' | 'PAUSED' | 'COMPLETED';

/** Opens the campaign wizard (CAM-01); hidden without `campaigns.edit`. */
function NewCampaignButton() {
  const { href } = useWorkspace();
  const canEdit = useCan('campaigns.edit');
  if (!canEdit) return null;
  return (
    <Button asChild className="h-11 sm:h-9">
      <Link href={href('campaigns/new')}>
        <Plus aria-hidden /> New campaign
      </Link>
    </Button>
  );
}

// ------------------------------------------------------------------ campaigns

const campaignColumns: Column<CampaignItem>[] = [
  { key: 'name', header: 'Campaign', mobile: 'title', cell: (c) => c.name },
  {
    key: 'status',
    header: 'Status',
    mobile: 'meta',
    cell: (c) => {
      const reason = c.status === 'PAUSED' ? pauseReason(c.pausedReason) : null;
      return (
        <span className="inline-flex flex-col items-start gap-1">
          <StatusBadge status={c.status} />
          {reason && (
            <span className="text-xs text-muted-foreground">
              {CAMPAIGN_PAUSE_REASON_LABELS[reason].replace(/^Paused: /, '')}
            </span>
          )}
        </span>
      );
    },
  },
  {
    key: 'icp',
    header: 'ICP',
    priority: 3,
    mobile: 'subtitle',
    cell: (c) => <span className="text-muted-foreground">{c.icpName}</span>,
  },
  {
    key: 'recipients',
    header: 'Recipients',
    priority: 2,
    align: 'right',
    cell: (c) => c.recipients,
  },
  { key: 'sent', header: 'Sent', align: 'right', mobile: 'meta', cell: (c) => `${c.sent} sent` },
  { key: 'replies', header: 'Replies', align: 'right', priority: 2, cell: (c) => c.replies },
  { key: 'meetings', header: 'Meetings', align: 'right', priority: 2, cell: (c) => c.meetings },
  {
    key: 'launched',
    header: 'Launched',
    align: 'right',
    priority: 3,
    cell: (c) => <LocalTime iso={c.launchedAt} />,
  },
];

export function CampaignsView({ initial }: { initial: Initial<CampaignItem> }) {
  const { href, project } = useWorkspace();
  const [status, setStatus] = useState<CampaignStatusFilter>('');
  const [q, setQ] = useState('');
  // Campaigns are project-scoped (ADR-0036): the selected project from the sidebar.
  const query = useWorkspaceList(
    'campaigns',
    CampaignItemSchema,
    { project: project?.id, status: status || undefined, q: q || undefined },
    { ...initial, params: { project: project?.id, status: undefined, q: undefined } },
  );
  return (
    <div className="space-y-6">
      <PageHeader
        title="Campaigns"
        description={
          project
            ? `Personalized email sequences for ${project.domain}, sent from your own mailboxes.`
            : 'Personalized email sequences sent from your own mailboxes.'
        }
        actions={<NewCampaignButton />}
      />
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <SearchInput value={q} onChange={setQ} placeholder="Search campaigns" />
        <FilterPills
          label="Status"
          value={status}
          onChange={setStatus}
          options={[
            { value: '', label: 'All' },
            { value: 'DRAFT', label: 'Draft' },
            { value: 'PENDING_APPROVAL', label: 'Pending approval' },
            { value: 'ACTIVE', label: 'Active' },
            { value: 'PAUSED', label: 'Paused' },
            { value: 'COMPLETED', label: 'Completed' },
          ]}
        />
      </div>
      {query.isPending ? (
        <TableSkeleton />
      ) : query.isError ? (
        <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />
      ) : query.rows.length === 0 ? (
        status || q ? (
          <EmptyState
            icon={Send}
            title="No campaigns match your filters"
            description="Try another status or search."
            action={
              <Button
                variant="outline"
                className="h-11 sm:h-9"
                onClick={() => {
                  setStatus('');
                  setQ('');
                }}
              >
                Clear filters
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon={Send}
            title="Your campaigns will appear here"
            description="Turn a lead list into a personalized sequence. Every email is reviewed before it sends."
            action={<NewCampaignButton />}
          />
        )
      ) : (
        <DataTable
          columns={campaignColumns}
          rows={query.rows}
          caption="Campaigns"
          href={(c) => href(`campaigns/${c.id}`)}
          footer={
            <LoadMore
              hasMore={Boolean(query.hasNextPage)}
              loading={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            />
          }
        />
      )}
    </div>
  );
}
