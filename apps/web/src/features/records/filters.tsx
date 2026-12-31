'use client';

import {
  COUNTRY_CODES,
  EMPLOYEE_RANGES,
  INDUSTRIES,
  IcpOverviewSchema,
  type RecordSort,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { Checkbox } from '@lga/ui/components/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@lga/ui/components/dropdown-menu';
import { Label } from '@lga/ui/components/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@lga/ui/components/sheet';
import { useQuery } from '@tanstack/react-query';
import { Columns3, SlidersHorizontal, X } from 'lucide-react';
import { type ReactNode, useMemo, useState, useSyncExternalStore } from 'react';
import type { Column } from '@/components/data-table';
import { MultiSelect, type Option } from '@/components/multi-select';
import { countryOptions } from '@/lib/countries';
import { api } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';
import { humanize } from '@/lib/format';

// ------------------------------------------------------------------ filters, sort, columns

export interface FilterDef {
  key: string;
  label: string;
  options: readonly Option[];
  /** One value at a time (the API takes a single id): picking another replaces it. */
  single?: boolean;
}

export type FilterValues = Record<string, string[]>;

export const SORT_OPTIONS: Array<{ value: RecordSort; label: string }> = [
  { value: '-createdAt', label: 'Newest first' },
  { value: 'createdAt', label: 'Oldest first' },
  { value: 'name', label: 'Name A–Z' },
  { value: '-name', label: 'Name Z–A' },
];

export const industryOptions: Option[] = INDUSTRIES.map((i) => ({ value: i, label: i }));
export const sizeOptions: Option[] = EMPLOYEE_RANGES.map((r) => ({ value: r, label: r }));

/** Query params for the API: multi-value filters as comma lists (ADR-0049). */
export function filterParams(values: FilterValues): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(values).map(([k, v]) => [k, v.length ? v.join(',') : undefined]),
  );
}

export const activeFilterCount = (values: FilterValues) =>
  Object.values(values).filter((v) => v.length > 0).length;

/**
 * Filters in a sheet (bottom on mobile, side on desktop; PRD §10.3), sort, and the applied
 * filters as removable chips so they stay visible.
 */
export function FilterBar({
  filters,
  values,
  onChange,
  sort,
  onSort,
  extra,
}: {
  filters: FilterDef[];
  values: FilterValues;
  onChange: (next: FilterValues) => void;
  sort: RecordSort;
  onSort: (sort: RecordSort) => void;
  extra?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const count = activeFilterCount(values);
  const labelOf = (f: FilterDef, v: string) => f.options.find((o) => o.value === v)?.label ?? v;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          className="min-h-11 sm:min-h-9"
          onClick={() => setOpen(true)}
        >
          <SlidersHorizontal aria-hidden /> Filters{count > 0 ? ` (${count})` : ''}
        </Button>
        <Select value={sort} onValueChange={(v) => onSort(v as RecordSort)}>
          <SelectTrigger aria-label="Sort" className="min-h-11 w-40 sm:min-h-9">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SORT_OPTIONS.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {extra}
      </div>
      {count > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label="Applied filters">
          {filters.flatMap((f) =>
            (values[f.key] ?? []).map((v) => (
              <li key={`${f.key}-${v}`}>
                <Badge
                  variant="outline"
                  className="h-auto gap-1 py-0 pr-0 text-sm font-normal sm:py-1 sm:pr-1"
                >
                  <span className="text-muted-foreground">{f.label}:</span> {labelOf(f, v)}
                  <button
                    type="button"
                    className="inline-flex size-11 items-center justify-center rounded-sm hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:size-6"
                    aria-label={`Remove ${f.label} ${labelOf(f, v)}`}
                    onClick={() =>
                      onChange({ ...values, [f.key]: (values[f.key] ?? []).filter((x) => x !== v) })
                    }
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                </Badge>
              </li>
            )),
          )}
          <li>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 sm:min-h-7"
              onClick={() => onChange(Object.fromEntries(filters.map((f) => [f.key, []])))}
            >
              Clear all
            </Button>
          </li>
        </ul>
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="filters" className="gap-0 overflow-y-auto">
          <SheetHeader>
            <SheetTitle>Filters</SheetTitle>
            <SheetDescription>Results update as you choose.</SheetDescription>
          </SheetHeader>
          <div className="space-y-6 p-4">
            {filters.map((f) => (
              <div key={f.key} className="space-y-2">
                <Label className="text-sm font-medium">{f.label}</Label>
                <MultiSelect
                  label={f.label}
                  options={f.options}
                  value={values[f.key] ?? []}
                  onChange={(next) =>
                    onChange({ ...values, [f.key]: f.single ? next.slice(-1) : next })
                  }
                  placeholder={`Search ${f.label.toLowerCase()}…`}
                />
              </div>
            ))}
          </div>
          <div className="sticky bottom-0 mt-auto border-t bg-background p-4">
            <Button className="min-h-11 w-full" onClick={() => setOpen(false)}>
              Show results
            </Button>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}

const COLUMNS_EVENT = 'lga-columns';
const subscribeColumns = (cb: () => void) => {
  window.addEventListener('storage', cb);
  window.addEventListener(COLUMNS_EVENT, cb);
  return () => {
    window.removeEventListener('storage', cb);
    window.removeEventListener(COLUMNS_EVENT, cb);
  };
};

/** Column visibility (PRD DISC-05 AC1), kept per grid in this browser. */
export function useColumnVisibility(grid: string) {
  const key = `lga.columns.${grid}`;
  const raw = useSyncExternalStore(
    subscribeColumns,
    () => window.localStorage.getItem(key),
    () => null,
  );
  const hidden = useMemo(() => {
    try {
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : []);
    } catch {
      return new Set<string>();
    }
  }, [raw]);
  const toggle = (column: string) => {
    const next = new Set(hidden);
    if (next.has(column)) next.delete(column);
    else next.add(column);
    window.localStorage.setItem(key, JSON.stringify([...next]));
    window.dispatchEvent(new Event(COLUMNS_EVENT));
  };
  return { hidden, toggle };
}

export function ColumnsMenu<T>({
  columns,
  visibility,
}: {
  columns: Column<T>[];
  visibility: ReturnType<typeof useColumnVisibility>;
}) {
  // The first column (the record's name) always shows.
  const optional = columns.slice(1);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" className="hidden min-h-9 sm:inline-flex">
          <Columns3 aria-hidden /> Columns
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>Show columns</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {optional.map((c) => (
          <DropdownMenuItem
            key={c.key}
            role="menuitemcheckbox"
            aria-checked={!visibility.hidden.has(c.key)}
            onSelect={(e) => {
              e.preventDefault();
              visibility.toggle(c.key);
            }}
          >
            <Checkbox
              tabIndex={-1}
              aria-hidden
              readOnly
              checked={!visibility.hidden.has(c.key)}
              className="pointer-events-none"
            />
            {c.header}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Every ICP version, for the grid's ICP filter (leads may belong to an older version). */
export function useIcpFilterOptions(): Option[] {
  const { base, membership } = useWorkspace();
  const query = useQuery({
    queryKey: ['ws', membership.workspace.id, 'icps'],
    queryFn: () => api(`${base}/icps`, IcpOverviewSchema),
  });
  return useMemo(
    () =>
      (query.data?.profiles ?? []).flatMap((p) =>
        p.icps.map((i) => ({
          value: i.id,
          label: `${i.name} · ${p.name}${i.status === 'ACTIVE' ? '' : ` (${humanize(i.status)})`}`,
        })),
      ),
    [query.data],
  );
}

/** Active ICPs, fetched only while a dialog that needs them is open. */
export function useActiveIcps(enabled: boolean) {
  const { base, membership } = useWorkspace();
  const query = useQuery({
    queryKey: ['ws', membership.workspace.id, 'icps'],
    queryFn: () => api(`${base}/icps`, IcpOverviewSchema),
    enabled,
  });
  const icps = useMemo(
    () =>
      (query.data?.profiles ?? []).flatMap((p) =>
        p.icps
          .filter((i) => i.status === 'ACTIVE')
          .map((i) => ({ id: i.id, name: i.name, profileName: p.name })),
      ),
    [query.data],
  );
  return { icps, query };
}

/** Country code list for filters (same names as the ICP editor). */
export const countryFilterOptions = (): Option[] =>
  countryOptions().filter((o) => (COUNTRY_CODES as readonly string[]).includes(o.value));
