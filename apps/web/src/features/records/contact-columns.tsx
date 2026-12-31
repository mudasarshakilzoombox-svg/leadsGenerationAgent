'use client';

import { type ContactItem } from '@lga/contracts';
import { type Column } from '@/components/data-table';
import { EmailStatusBadge, StatusBadge } from '@/components/data';
import { humanize } from '@/lib/format';
import { CountryPolicyBadge } from '../country-policy-badge';

// ------------------------------------------------------------------ contacts

export const contactColumns: Column<ContactItem>[] = [
  {
    key: 'name',
    header: 'Name',
    mobile: 'title',
    cell: (c) => c.fullName ?? c.email ?? 'Unnamed contact',
  },
  {
    key: 'title',
    header: 'Title',
    mobile: 'subtitle',
    priority: 2,
    cell: (c) => <span className="text-muted-foreground">{c.title ?? '—'}</span>,
  },
  { key: 'company', header: 'Company', mobile: 'meta', cell: (c) => c.company?.name ?? '—' },
  {
    key: 'email',
    header: 'Email',
    priority: 3,
    cell: (c) => <span className="text-muted-foreground">{c.email ?? '—'}</span>,
  },
  {
    key: 'emailStatus',
    header: 'Email status',
    mobile: 'meta',
    cell: (c) => (
      <EmailStatusBadge
        status={c.emailStatus}
        pending={c.verificationPending || c.emailSearchPending}
        pendingLabel={c.emailSearchPending ? 'Finding email…' : 'Verifying…'}
      />
    ),
  },
  {
    key: 'country',
    header: 'Country',
    priority: 3,
    cell: (c) => (
      <span className="flex flex-col items-start gap-1">
        {c.country ?? '—'}
        {/* Only the per-contact block shows here; a missing workspace attestation is shown on
            the contact and on the compliance page, not on every row. */}
        {c.countryPolicy.status === 'BLOCKED' && <CountryPolicyBadge status="BLOCKED" />}
      </span>
    ),
  },
  {
    key: 'source',
    header: 'Source',
    priority: 3,
    cell: (c) => <span className="text-muted-foreground">{humanize(c.source)}</span>,
  },
  {
    key: 'status',
    header: 'Status',
    priority: 3,
    mobile: 'meta',
    cell: (c) => (c.status === 'ACTIVE' ? '—' : <StatusBadge status={c.status} />),
  },
];
