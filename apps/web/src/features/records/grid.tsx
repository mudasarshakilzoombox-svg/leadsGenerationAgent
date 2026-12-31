'use client';

import { type RecordSort } from '@lga/contracts';
import { useState } from 'react';
import { type Column } from '@/components/data-table';
import { FilterPills } from '@/components/data';
import { formatRelative } from '@/lib/format';
import { activeFilterCount, filterParams, type FilterValues, useColumnVisibility } from './filters';
import { useSelection } from './selection';
import { useCan } from '@/lib/workspace-context';

// ------------------------------------------------------------------ record grids (DISC-05)

export type GridView = '' | 'excluded' | 'deleted';

/**
 * Search, filters, sort, "Recently deleted", selection and column visibility for a records grid.
 * Changing what is shown clears the selection, so a bulk action never hits hidden rows.
 */
export function useRecordGrid(grid: string, excludedStatus: string) {
  const [q, setQRaw] = useState('');
  const [filters, setFiltersRaw] = useState<FilterValues>({});
  const [sort, setSortRaw] = useState<RecordSort>('-createdAt');
  const [view, setViewRaw] = useState<GridView>('');
  const selection = useSelection();
  const visibility = useColumnVisibility(grid);
  const reset =
    <A,>(set: (v: A) => void) =>
    (v: A) => {
      set(v);
      selection.clear();
    };
  const params: Record<string, string | undefined> = {
    q: q || undefined,
    sort: sort === '-createdAt' ? undefined : sort,
    status: view === 'excluded' ? excludedStatus : undefined,
    deleted: view === 'deleted' ? 'true' : undefined,
    ...filterParams(filters),
  };
  return {
    q,
    setQ: reset(setQRaw),
    filters,
    setFilters: reset(setFiltersRaw),
    sort,
    setSort: reset(setSortRaw),
    view,
    setView: reset(setViewRaw),
    selection,
    visibility,
    params,
    filtered: Boolean(q || view || activeFilterCount(filters)),
    clearAll: () => {
      setQRaw('');
      setFiltersRaw({});
      setViewRaw('');
      selection.clear();
    },
  };
}

export function GridViewPills({
  value,
  onChange,
  excludedLabel,
}: {
  value: GridView;
  onChange: (v: GridView) => void;
  excludedLabel: string;
}) {
  const canDelete = useCan('contacts.delete');
  return (
    <FilterPills<'excluded' | 'deleted'>
      label="Show"
      value={value}
      onChange={onChange}
      options={[
        { value: '', label: 'All' },
        { value: 'excluded', label: excludedLabel },
        ...(canDelete ? [{ value: 'deleted' as const, label: 'Recently deleted' }] : []),
      ]}
    />
  );
}

export const deletedColumn = <T extends { deletedAt: string | null }>(): Column<T> => ({
  key: 'deleted',
  header: 'Deleted',
  align: 'right',
  mobile: 'meta',
  cell: (r) => (
    <span className="text-muted-foreground" suppressHydrationWarning>
      {r.deletedAt ? `Deleted ${formatRelative(r.deletedAt)}` : '—'}
    </span>
  ),
});
