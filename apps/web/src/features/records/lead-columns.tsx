'use client';

import { RelativeTime } from '@/components/local-time';
import { type LeadItem } from '@lga/contracts';
import { type Column } from '@/components/data-table';
import { StatusBadge } from '@/components/data';

import { LeadScoreCell } from '../lead-score';

// ------------------------------------------------------------------ leads (Find Leads)

export const leadColumns: Column<LeadItem>[] = [
  {
    key: 'name',
    header: 'Lead',
    mobile: 'title',
    cell: (l) => l.contact.fullName ?? l.contact.email ?? 'Unnamed contact',
  },
  {
    key: 'title',
    header: 'Title',
    mobile: 'subtitle',
    priority: 2,
    cell: (l) => <span className="text-muted-foreground">{l.contact.title ?? '—'}</span>,
  },
  { key: 'company', header: 'Company', mobile: 'meta', cell: (l) => l.company?.name ?? '—' },
  {
    key: 'score',
    header: 'Score',
    mobile: 'meta',
    cell: (l) => <LeadScoreCell lead={l} />,
  },
  {
    key: 'stage',
    header: 'Stage',
    priority: 2,
    mobile: 'meta',
    cell: (l) => <StatusBadge status={l.stage} />,
  },
  {
    key: 'email',
    header: 'Email status',
    priority: 3,
    cell: (l) => <StatusBadge status={l.contact.emailStatus} />,
  },
  {
    key: 'icp',
    header: 'ICP',
    priority: 3,
    cell: (l) => <span className="text-muted-foreground">{l.icp.name}</span>,
  },
  {
    key: 'added',
    header: 'Added',
    priority: 3,
    align: 'right',
    // Relative times can tick over between server render and hydration.
    cell: (l) => (
      <span className="text-muted-foreground" suppressHydrationWarning>
        <RelativeTime iso={l.createdAt} />
      </span>
    ),
  },
];
