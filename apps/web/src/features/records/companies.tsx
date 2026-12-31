'use client';

import dynamic from 'next/dynamic';
import { type CompanyItem, CompanyItemSchema } from '@lga/contracts';
import { Building2 } from 'lucide-react';
import { useMemo } from 'react';
import { PageHeader, SearchInput } from '@/components/data';
import { EmptyState } from '@/components/states';
import { RunDiscoveryLink } from '../discovery-runs';
import { AddCompanyButton } from './add-buttons';
import { BulkBar, SelectToggle } from './selection';
import {
  ColumnsMenu,
  countryFilterOptions,
  FilterBar,
  type FilterDef,
  industryOptions,
  sizeOptions,
} from './filters';
import { useWorkspaceList } from '@/lib/use-list';
import { useWorkspace } from '@/lib/workspace-context';
import { Initial, ListBody } from './list-body';
import { useRecordGrid, deletedColumn, GridViewPills } from './grid';
import { companyColumns } from './company-columns';

const GridBulkActions = dynamic(() => import('./bulk-actions').then((m) => m.GridBulkActions), {
  ssr: false,
});

export function CompaniesView({ initial }: { initial: Initial<CompanyItem> }) {
  const { href } = useWorkspace();
  const grid = useRecordGrid('companies', 'EXCLUDED');
  const countries = useMemo(() => countryFilterOptions(), []);
  const filters: FilterDef[] = [
    { key: 'industry', label: 'Industry', options: industryOptions },
    { key: 'employeeRange', label: 'Employees', options: sizeOptions },
    { key: 'hqCountry', label: 'Headquarters', options: countries },
  ];
  const query = useWorkspaceList(
    'companies',
    CompanyItemSchema,
    grid.params,
    { ...initial, params: {} },
    { pollWhile: (c) => c.enrichmentPending || c.researchPending },
  );
  const columns = [
    ...companyColumns.filter((c) => !grid.visibility.hidden.has(c.key)),
    ...(grid.view === 'deleted' ? [deletedColumn<CompanyItem>()] : []),
  ];
  const ids = [...grid.selection.selected];
  return (
    <div className="space-y-6 pb-44 sm:pb-0">
      <PageHeader
        title="Companies"
        description="Accounts in this workspace, with where each detail came from."
        actions={<AddCompanyButton />}
      />
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <SearchInput value={grid.q} onChange={grid.setQ} placeholder="Search company or domain" />
        <GridViewPills value={grid.view} onChange={grid.setView} excludedLabel="Excluded" />
      </div>
      <FilterBar
        filters={filters}
        values={grid.filters}
        onChange={grid.setFilters}
        sort={grid.sort}
        onSort={grid.setSort}
        extra={
          <>
            <ColumnsMenu columns={companyColumns} visibility={grid.visibility} />
            <SelectToggle selection={grid.selection} />
          </>
        }
      />
      <ListBody
        query={query}
        columns={columns}
        caption="Companies"
        href={(c: CompanyItem) => href(`companies/${c.id}`)}
        filtered={grid.filtered}
        onClear={grid.clearAll}
        selection={{ ...grid.selection, label: (c: CompanyItem) => c.name }}
        empty={
          <EmptyState
            icon={Building2}
            title="Companies you add will appear here"
            description="Companies are created when you discover, import or add leads."
            action={<RunDiscoveryLink />}
            secondary={<AddCompanyButton />}
          />
        }
      />
      <BulkBar count={ids.length} onClear={grid.selection.clear}>
        <GridBulkActions
          resource="companies"
          view={grid.view}
          ids={ids}
          onDone={grid.selection.clear}
        />
      </BulkBar>
    </div>
  );
}
