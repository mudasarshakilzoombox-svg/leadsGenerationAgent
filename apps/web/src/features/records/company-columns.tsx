'use client';

import { type CompanyItem } from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Loader2 } from 'lucide-react';
import { type Column } from '@/components/data-table';
import { StatusBadge } from '@/components/data';

// ------------------------------------------------------------------ companies

export const companyColumns: Column<CompanyItem>[] = [
  {
    key: 'name',
    header: 'Company',
    mobile: 'title',
    cell: (c) =>
      c.enrichmentPending || c.researchPending ? (
        <span className="inline-flex items-center gap-2">
          {c.name}
          <Badge variant="outline" className="gap-1 font-normal text-muted-foreground">
            <Loader2 className="size-3 motion-safe:animate-spin" aria-hidden />
            {c.enrichmentPending ? 'Enriching…' : 'Finding facts…'}
          </Badge>
        </span>
      ) : (
        c.name
      ),
  },
  {
    key: 'domain',
    header: 'Domain',
    mobile: 'subtitle',
    cell: (c) => <span className="text-muted-foreground">{c.domain}</span>,
  },
  {
    key: 'industry',
    header: 'Industry',
    priority: 2,
    mobile: 'meta',
    cell: (c) => c.industry ?? '—',
  },
  { key: 'size', header: 'Employees', priority: 2, cell: (c) => c.employeeRange ?? '—' },
  { key: 'country', header: 'Country', priority: 3, cell: (c) => c.hqCountry ?? '—' },
  {
    key: 'status',
    header: 'Status',
    priority: 3,
    mobile: 'meta',
    cell: (c) => (c.status === 'ACTIVE' ? '—' : <StatusBadge status={c.status} />),
  },
  {
    key: 'contacts',
    header: 'Contacts',
    align: 'right',
    mobile: 'meta',
    cell: (c) => `${c.contactsCount}`,
  },
];
