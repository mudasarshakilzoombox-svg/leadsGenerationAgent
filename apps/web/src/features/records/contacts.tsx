'use client';

import dynamic from 'next/dynamic';
import {
  type ContactItem,
  ContactItemSchema,
  EMAIL_STATUSES,
  RECORD_SOURCES,
  SENIORITIES,
  TIERS,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { ListChecks, Users } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useMemo, useState } from 'react';
import { EMAIL_STATUS_LABEL, PageHeader, SearchInput } from '@/components/data';
import { ContactsLimitNotice } from '@/components/limits';
import type { Option } from '@/components/multi-select';
import { EmptyState } from '@/components/states';
import { humanize } from '@/lib/format';
import { RunDiscoveryLink } from '../discovery-runs';
import { AddContactButton } from './add-buttons';
import { BulkBar, SelectToggle } from './selection';
import {
  ColumnsMenu,
  countryFilterOptions,
  FilterBar,
  type FilterDef,
  industryOptions,
  sizeOptions,
  useIcpFilterOptions,
} from './filters';
import { ExportContactsButton } from './export-contacts';
import { useWorkspaceList } from '@/lib/use-list';
import { useWorkspace } from '@/lib/workspace-context';
import { Initial, ListBody } from './list-body';
import { useRecordGrid, deletedColumn, GridViewPills } from './grid';
import { contactColumns } from './contact-columns';
import { lazyDialog } from '@/components/lazy-dialog';

const GridBulkActions = dynamic(() => import('./bulk-actions').then((m) => m.GridBulkActions), {
  ssr: false,
});
const AddToListDialog = lazyDialog(() => import('./add-to-list').then((m) => m.AddToListDialog));

const opts = (values: readonly string[], label: (v: string) => string = humanize): Option[] =>
  values.map((v) => ({ value: v, label: label(v) }));

export function ContactsView({ initial }: { initial: Initial<ContactItem> }) {
  const { href } = useWorkspace();
  const search = useSearchParams();
  const companyId = search.get('companyId') ?? undefined;
  const grid = useRecordGrid('contacts', 'DO_NOT_CONTACT');
  const [listOpen, setListOpen] = useState(false);
  const countries = useMemo(() => countryFilterOptions(), []);
  const icps = useIcpFilterOptions();
  const filters: FilterDef[] = [
    {
      key: 'emailStatus',
      label: 'Email status',
      options: opts(EMAIL_STATUSES, (v) => EMAIL_STATUS_LABEL[v] ?? humanize(v)),
    },
    { key: 'source', label: 'Source', options: opts(RECORD_SOURCES) },
    { key: 'country', label: 'Country', options: countries },
    { key: 'seniority', label: 'Seniority', options: opts(SENIORITIES) },
    { key: 'industry', label: 'Company industry', options: industryOptions },
    { key: 'employeeRange', label: 'Company size', options: sizeOptions },
    { key: 'icpId', label: 'ICP', options: icps, single: true },
    { key: 'tier', label: 'Lead tier', options: opts(TIERS, (t) => `Tier ${t}`) },
  ];
  const params = { ...grid.params, companyId };
  const query = useWorkspaceList(
    'contacts',
    ContactItemSchema,
    params,
    { ...initial, params: {} },
    { pollWhile: (c) => c.verificationPending || c.emailSearchPending },
  );
  const columns = [
    ...contactColumns.filter((c) => !grid.visibility.hidden.has(c.key)),
    ...(grid.view === 'deleted' ? [deletedColumn<ContactItem>()] : []),
  ];
  const ids = [...grid.selection.selected];
  const exportFilters = {
    q: grid.q || undefined,
    sort: grid.sort,
    companyId,
    status: grid.view === 'excluded' ? 'DO_NOT_CONTACT' : undefined,
    ...grid.filters,
    // Single-value filters go as one id (the same contract as the grid query).
    icpId: grid.filters.icpId?.[0],
  };
  return (
    <div className="space-y-6 pb-44 sm:pb-0">
      <PageHeader
        title="Contacts"
        description="Business contacts, their email status and data sources."
        actions={
          <>
            {grid.view !== 'deleted' && <ExportContactsButton filters={exportFilters} />}
            <AddContactButton />
          </>
        }
      />
      <ContactsLimitNotice onManagePage />
      {companyId && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant="outline">Contacts at one company</Badge>
          <Button variant="ghost" size="sm" className="min-h-11 sm:min-h-9" asChild>
            <Link href={href('contacts')}>Show all contacts</Link>
          </Button>
        </div>
      )}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <SearchInput
          value={grid.q}
          onChange={grid.setQ}
          placeholder="Search name, email or title"
        />
        <GridViewPills value={grid.view} onChange={grid.setView} excludedLabel="Do not contact" />
      </div>
      <FilterBar
        filters={filters}
        values={grid.filters}
        onChange={grid.setFilters}
        sort={grid.sort}
        onSort={grid.setSort}
        extra={
          <>
            <ColumnsMenu columns={contactColumns} visibility={grid.visibility} />
            <SelectToggle selection={grid.selection} />
          </>
        }
      />
      <ListBody
        query={query}
        columns={columns}
        caption="Contacts"
        href={(c: ContactItem) => href(`contacts/${c.id}`)}
        filtered={grid.filtered}
        onClear={grid.clearAll}
        selection={{
          ...grid.selection,
          label: (c: ContactItem) => c.fullName ?? c.email ?? 'Unnamed contact',
        }}
        empty={
          <EmptyState
            icon={Users}
            title="Contacts you add will appear here"
            description="Discover, import or add contacts to build your list."
            action={<RunDiscoveryLink />}
            secondary={<AddContactButton />}
          />
        }
      />
      <BulkBar count={ids.length} onClear={grid.selection.clear}>
        <GridBulkActions
          resource="contacts"
          view={grid.view}
          ids={ids}
          onDone={grid.selection.clear}
          extra={
            <Button size="sm" className="min-h-11 sm:min-h-8" onClick={() => setListOpen(true)}>
              <ListChecks aria-hidden /> Add to list
            </Button>
          }
        />
      </BulkBar>
      <AddToListDialog
        open={listOpen}
        onOpenChange={setListOpen}
        target={{ contactIds: ids }}
        onDone={grid.selection.clear}
      />
    </div>
  );
}
