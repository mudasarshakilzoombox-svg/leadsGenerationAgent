'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import {
  BULK_MAX_IDS,
  type CompanyDetail,
  type CompanyItem,
  type DiscoveryRunPage,
  type ImportPage,
  CompanyItemSchema,
  type ContactDetail,
  type ContactItem,
  ContactItemSchema,
  EMAIL_STATUSES,
  type IcpOverview,
  type LEAD_SORTS,
  type LeadItem,
  LeadItemSchema,
  type LeadListDetail,
  type LeadListItem,
  LeadListItemSchema,
  LeadListSchema,
  RECORD_SOURCES,
  type RecordSort,
  SENIORITIES,
  TIERS,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { Input } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { cn } from '@lga/ui/lib/utils';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Ban,
  Building2,
  Loader2,
  ListChecks,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Target,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import {
  type Column,
  DataTable,
  DetailList,
  EMAIL_STATUS_LABEL,
  EmailStatusBadge,
  FilterPills,
  LoadMore,
  PageHeader,
  SearchInput,
  StatusBadge,
  type TableSelection,
} from '@/components/data';
import { ContactsLimitNotice } from '@/components/limits';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import type { Option } from '@/components/multi-select';
import { ConfirmDialog, EmptyState, ErrorPanel, TableSkeleton } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { formatDate, formatDateTime, formatRelative, humanize } from '@/lib/format';
import { DiscoveryRunsSection, RunDiscoveryLink } from './discovery';
import { LogMeetingButton } from './meetings/meeting-dialog';
import { EnrollButton } from './add-to-campaign';
import { ImportCsvLink, ImportsSection } from './imports';
import { CountryPolicyBadge, SuppressedBadge } from './compliance';
import { countryName, ProfileIcpsSection } from './icps';
import {
  activeFilterCount,
  AddCompanyButton,
  AddContactButton,
  AddToListDialog,
  BulkBar,
  ColumnsMenu,
  countryFilterOptions,
  EditCompanyDialog,
  EditContactDialog,
  ExportContactsButton,
  FilterBar,
  type FilterDef,
  filterParams,
  type FilterValues,
  industryOptions,
  RecordActions,
  SelectToggle,
  sizeOptions,
  useBulk,
  useColumnVisibility,
  useIcpFilterOptions,
  useSelection,
} from './records-tools';
import { useWorkspaceList } from '@/lib/use-list';
import { EnrichmentButton, HomepageFactsCard } from './enrichment';
import { LeadScoreCell, LeadScoresCard } from './scoring';
import { useCan, useWorkspace } from '@/lib/workspace-context';

const RemovedCountSchema = z.object({ removed: z.number().int() });

type Initial<T> = { data: T[]; nextCursor: string | null };
type LeadSort = (typeof LEAD_SORTS)[number];

/** What a list body needs from `useWorkspaceList`. */
export interface ListQueryState<T> {
  rows: T[];
  isPending: boolean;
  isError: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  refetch: () => unknown;
  fetchNextPage: () => unknown;
}

function ListBody<T extends { id: string }>({
  query,
  columns,
  caption,
  href,
  empty,
  filtered,
  onClear,
  selection,
}: {
  query: ListQueryState<T>;
  columns: Column<T>[];
  caption: string;
  href?: (row: T) => string;
  empty: ReactNode;
  filtered: boolean;
  onClear: () => void;
  selection?: TableSelection<T>;
}) {
  if (query.isPending) return <TableSkeleton columns={Math.min(columns.length, 6)} />;
  if (query.isError) return <ErrorPanel onRetry={() => void query.refetch()} />;
  if (query.rows.length === 0) {
    return filtered ? (
      <EmptyState
        icon={Search}
        title="No results match your filters"
        description="Try a different search or clear the filters."
        action={
          <Button variant="outline" size="sm" onClick={onClear}>
            Clear filters
          </Button>
        }
      />
    ) : (
      empty
    );
  }
  return (
    <DataTable
      columns={columns}
      rows={query.rows}
      caption={caption}
      {...(href ? { href } : {})}
      {...(selection ? { selection } : {})}
      footer={
        <LoadMore
          hasMore={Boolean(query.hasNextPage)}
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        />
      }
    />
  );
}

// ------------------------------------------------------------------ leads (Find Leads)

const leadColumns: Column<LeadItem>[] = [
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
        {formatRelative(l.createdAt)}
      </span>
    ),
  },
];

export function FindLeadsView({
  initial,
  runs = null,
  imports = null,
}: {
  initial: Initial<LeadItem>;
  runs?: DiscoveryRunPage | null;
  imports?: ImportPage | null;
}) {
  const { href } = useWorkspace();
  const canEdit = useCan('contacts.edit');
  const search = useSearchParams();
  const selection = useSelection();
  const [listOpen, setListOpen] = useState(false);
  // Changing what is shown clears the selection, so a bulk action never hits hidden rows.
  const resetting =
    <A,>(set: (v: A) => void) =>
    (v: A) => {
      set(v);
      selection.clear();
    };
  const [runId, setRunIdRaw] = useState<string | undefined>(search.get('run') ?? undefined);
  const [importId, setImportIdRaw] = useState<string | undefined>(
    search.get('import') ?? undefined,
  );
  const [tier, setTierRaw] = useState<'' | 'A' | 'B' | 'C' | 'D'>('');
  const [q, setQRaw] = useState('');
  const [sort, setSortRaw] = useState<LeadSort>('newest');
  const setRunId = resetting(setRunIdRaw);
  const setImportId = resetting(setImportIdRaw);
  const setTier = resetting(setTierRaw);
  const setQ = resetting(setQRaw);
  const setSort = resetting(setSortRaw);
  const params = {
    tier: tier || undefined,
    q: q || undefined,
    discoveryRunId: runId,
    importBatchId: importId,
    sort: sort === 'newest' ? undefined : sort,
  };
  const query = useWorkspaceList(
    'leads',
    LeadItemSchema,
    params,
    {
      ...initial,
      params: {
        tier: undefined,
        q: undefined,
        discoveryRunId: undefined,
        importBatchId: undefined,
        sort: undefined,
      },
    },
    { pollWhile: (l) => l.scoringPending },
  );
  const ids = [...selection.selected];
  return (
    <div className="space-y-6">
      <PageHeader
        title="Find Leads"
        description="Scored prospects that match your ideal customer profiles."
        actions={
          <>
            <ImportCsvLink />
            <RunDiscoveryLink />
          </>
        }
      />
      <ContactsLimitNotice />
      <DiscoveryRunsSection initial={runs} />
      <ImportsSection initial={imports} />
      {(runId || importId) && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant="outline">
            {runId ? 'Leads from one discovery run' : 'Leads from one CSV import'}
          </Badge>
          <Button
            variant="ghost"
            size="sm"
            className="min-h-11 sm:min-h-9"
            onClick={() => {
              setRunId(undefined);
              setImportId(undefined);
            }}
          >
            Show all leads
          </Button>
        </div>
      )}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <SearchInput value={q} onChange={setQ} placeholder="Search name, email or company" />
        <div className="flex flex-wrap items-center gap-2">
          <FilterPills
            label="Tier"
            value={tier}
            onChange={setTier}
            options={[
              { value: '', label: 'All tiers' },
              { value: 'A', label: 'Tier A' },
              { value: 'B', label: 'Tier B' },
              { value: 'C', label: 'Tier C' },
              { value: 'D', label: 'Tier D' },
            ]}
          />
          <Select value={sort} onValueChange={(v) => setSort(v as LeadSort)}>
            <SelectTrigger className="min-h-11 w-auto sm:min-h-9" aria-label="Sort leads">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="newest">Newest first</SelectItem>
              <SelectItem value="score">Highest score</SelectItem>
            </SelectContent>
          </Select>
          {canEdit && <SelectToggle selection={selection} />}
        </div>
      </div>
      <ListBody
        query={query}
        columns={leadColumns}
        caption="Leads"
        href={(l: LeadItem) => href(`contacts/${l.contact.id}`)}
        filtered={Boolean(tier || q || runId || importId)}
        onClear={() => {
          setTierRaw('');
          setQRaw('');
          setRunIdRaw(undefined);
          setImportIdRaw(undefined);
          selection.clear();
        }}
        {...(canEdit
          ? {
              selection: {
                ...selection,
                label: (l: LeadItem) => l.contact.fullName ?? l.contact.email ?? 'Unnamed lead',
              },
            }
          : {})}
        empty={
          <EmptyState
            icon={Search}
            title="Leads you discover will appear here"
            description="Add leads by searching approved providers with your ICP or by importing a CSV."
            action={<RunDiscoveryLink />}
            secondary={<ImportCsvLink />}
          />
        }
      />
      <BulkBar count={ids.length} onClear={selection.clear}>
        <Button
          size="sm"
          className="min-h-11 sm:min-h-8"
          disabled={ids.length > BULK_MAX_IDS}
          title={ids.length > BULK_MAX_IDS ? `Select at most ${BULK_MAX_IDS} leads` : undefined}
          onClick={() => setListOpen(true)}
        >
          <ListChecks aria-hidden /> Add to list
        </Button>
      </BulkBar>
      <AddToListDialog
        open={listOpen}
        onOpenChange={setListOpen}
        target={{ leadIds: ids }}
        onDone={selection.clear}
      />
    </div>
  );
}

// ------------------------------------------------------------------ record grids (DISC-05)

type GridView = '' | 'excluded' | 'deleted';

/**
 * Search, filters, sort, "Recently deleted", selection and column visibility for a records grid.
 * Changing what is shown clears the selection, so a bulk action never hits hidden rows.
 */
function useRecordGrid(grid: string, excludedStatus: string) {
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

function GridViewPills({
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

/** Bulk actions shared by both grids (verify and enrich: ENR-01 to ENR-04, ADR-0050). */
function GridBulkActions({
  resource,
  view,
  ids,
  onDone,
  extra,
}: {
  resource: 'contacts' | 'companies';
  view: GridView;
  ids: string[];
  onDone: () => void;
  extra?: ReactNode;
}) {
  const canEdit = useCan('contacts.edit');
  const canDelete = useCan('contacts.delete');
  const [confirm, setConfirm] = useState(false);
  const bulk = useBulk(resource, onDone);
  const noun = resource === 'contacts' ? 'contact' : 'company';
  const count = `${ids.length.toLocaleString('en-US')} ${ids.length === 1 ? noun : resource}`;
  const btn = 'min-h-11 sm:min-h-8';
  if (view === 'deleted') {
    return (
      <Button
        size="sm"
        className={btn}
        disabled={bulk.isPending}
        onClick={() => bulk.mutate({ action: 'restore', ids })}
      >
        <RotateCcw aria-hidden /> Restore
      </Button>
    );
  }
  if (!canEdit) return null;
  return (
    <>
      {extra}
      {view === 'excluded' ? (
        <Button
          size="sm"
          variant="outline"
          className={btn}
          disabled={bulk.isPending}
          onClick={() => bulk.mutate({ action: 'include', ids })}
        >
          Include again
        </Button>
      ) : (
        <Button
          size="sm"
          variant="outline"
          className={btn}
          disabled={bulk.isPending}
          onClick={() => bulk.mutate({ action: 'exclude', ids })}
        >
          <Ban aria-hidden /> Exclude
        </Button>
      )}
      {view !== 'excluded' &&
        (resource === 'contacts' ? (
          <>
            <EnrichmentButton
              kind="verify"
              ids={ids}
              label="Verify"
              size="sm"
              variant="outline"
              className={btn}
              onDone={onDone}
            />
            <EnrichmentButton
              kind="find-email"
              ids={ids}
              size="sm"
              variant="outline"
              className={btn}
              onDone={onDone}
            />
            <EnrollButton
              source={{ kind: 'contacts', contactIds: ids }}
              what={count}
              label="Enroll"
              size="sm"
              variant="outline"
              className={btn}
              onDone={onDone}
            />
          </>
        ) : (
          <>
            <EnrichmentButton
              kind="enrich"
              ids={ids}
              size="sm"
              variant="outline"
              className={btn}
              onDone={onDone}
            />
            <EnrichmentButton
              kind="research"
              ids={ids}
              label="Homepage facts"
              size="sm"
              variant="outline"
              className={btn}
              onDone={onDone}
            />
          </>
        ))}
      {canDelete && (
        <Button
          size="sm"
          variant="outline"
          className={cn(btn, 'text-destructive-text')}
          onClick={() => setConfirm(true)}
        >
          <Trash2 aria-hidden /> Delete
        </Button>
      )}
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Delete ${count}?`}
        consequence={
          resource === 'companies'
            ? 'The companies and their contacts are hidden everywhere. You can restore them from "Recently deleted" for 30 days; after that they are deleted permanently.'
            : 'They are hidden everywhere. You can restore them from "Recently deleted" for 30 days; after that they are deleted permanently.'
        }
        confirmLabel={`Delete ${count}`}
        pending={bulk.isPending}
        onConfirm={() =>
          bulk.mutate({ action: 'delete', ids }, { onSuccess: () => setConfirm(false) })
        }
      />
    </>
  );
}

const deletedColumn = <T extends { deletedAt: string | null }>(): Column<T> => ({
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

// ------------------------------------------------------------------ companies

const companyColumns: Column<CompanyItem>[] = [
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

const SOURCE_TYPE_LABEL: Record<string, string> = {
  PROVIDER_API: 'Data provider',
  CSV_IMPORT: 'CSV import',
  MANUAL: 'Entered by hand',
  ENRICHMENT: 'Enrichment',
  WEBSITE: 'Company website',
  WEB_SEARCH: 'Web search',
};
const RECORD_SOURCE_LABEL: Record<string, string> = {
  DISCOVERY: 'Found through discovery',
  IMPORT: 'Imported from a CSV file',
  MANUAL: 'Added by hand',
  ENRICHMENT: 'Added by enrichment',
};
/** A provider is named only where it is a third party (Hunter, an enrichment source). */
const VENDOR_SOURCE_TYPES = new Set(['PROVIDER_API', 'ENRICHMENT', 'WEB_SEARCH']);
const FIELD_LABEL: Record<string, string> = {
  linkedinUrl: 'LinkedIn URL',
  hqCountry: 'Headquarters',
};
/** `firstName` → "First name". */
const fieldLabel = (field: string) =>
  FIELD_LABEL[field] ?? humanize(field.replace(/([a-z])([A-Z])/g, '$1_$2'));
const sourceLine = (p: CompanyDetail['provenance'][number]) =>
  [
    SOURCE_TYPE_LABEL[p.sourceType] ?? humanize(p.sourceType),
    VENDOR_SOURCE_TYPES.has(p.sourceType) ? humanize(p.provider) : null,
    humanize(p.lawfulBasis),
    formatDate(p.observedAt),
  ]
    .filter(Boolean)
    .join(' · ');

/**
 * PRD CMP-03: where each field came from, with the provider, lawful basis and date, so a data
 * subject's "where did you get my data" request has an answer.
 */
function DataSourcesCard({
  rows,
  summary,
}: {
  rows: CompanyDetail['provenance'];
  summary?: ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Data sources</CardTitle>
        <CardDescription>Where each field came from (GDPR Art. 14)</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {summary}
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No source has been recorded for these fields yet.
          </p>
        ) : (
          <ul className="divide-y text-sm" aria-label="Field sources">
            {rows.map((p) => (
              <li key={`${p.field}-${p.observedAt}`} className="space-y-0.5 py-2">
                <span className="block font-medium">{fieldLabel(p.field)}</span>
                <span className="block text-muted-foreground">{sourceLine(p)}</span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

/** Server-rendered detail pages refresh every 3 s while background work on them is pending. */
function useRefreshWhile(pending: boolean) {
  const router = useRouter();
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => router.refresh(), 3_000);
    return () => clearInterval(timer);
  }, [pending, router]);
}

export function CompanyDetailView({ company }: { company: CompanyDetail }) {
  const { href } = useWorkspace();
  const [editing, setEditing] = useState(false);
  useRefreshWhile(company.enrichmentPending);
  const active = company.status === 'ACTIVE';
  return (
    <div className="space-y-6">
      <PageHeader
        title={company.name}
        description={company.domain}
        back={{ href: href('companies'), label: 'Companies' }}
        actions={
          <>
            {company.status !== 'ACTIVE' && <StatusBadge status={company.status} />}
            {active && (
              <EnrichmentButton
                kind="enrich"
                ids={[company.id]}
                label={company.enrichmentPending ? 'Enriching…' : 'Enrich'}
                variant="outline"
                className="min-h-11 sm:min-h-9"
                disabled={company.enrichmentPending}
              />
            )}
            <RecordActions
              resource="companies"
              id={company.id}
              name={company.name}
              excluded={company.status !== 'ACTIVE'}
              onEdit={() => setEditing(true)}
            />
          </>
        }
      />
      {company.status !== 'ACTIVE' && (
        <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          Excluded: new discovery, imports and campaigns skip this company.
          {company.excludedReason ? ` Reason: ${company.excludedReason}` : ''}
        </p>
      )}
      <div className="grid-cols-1 grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="text-base">Company</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {company.description && (
              <p className="text-sm text-muted-foreground">{company.description}</p>
            )}
            <DetailList
              items={[
                { label: 'Industry', value: company.industry },
                { label: 'Employees', value: company.employeeCount ?? company.employeeRange },
                {
                  label: 'Headquarters',
                  value:
                    [company.hqCity, company.hqRegion, company.hqCountry]
                      .filter(Boolean)
                      .join(', ') || null,
                },
                {
                  label: 'Funding stage',
                  value: company.fundingStage ? humanize(company.fundingStage) : null,
                },
                {
                  label: 'Website',
                  value: company.websiteUrl ? (
                    <a
                      href={company.websiteUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="break-all underline"
                    >
                      {company.websiteUrl}
                    </a>
                  ) : null,
                },
                {
                  label: 'Technologies',
                  value: company.technologies.length ? (
                    <span className="flex flex-wrap gap-1">
                      {company.technologies.map((t) => (
                        <Badge key={t} variant="secondary">
                          {t}
                        </Badge>
                      ))}
                    </span>
                  ) : null,
                },
                {
                  label: 'Details enriched',
                  value: company.enrichedAt ? formatRelative(company.enrichedAt) : null,
                },
              ]}
            />
          </CardContent>
        </Card>
        <DataSourcesCard rows={company.provenance} />
      </div>
      {active && <HomepageFactsCard companyId={company.id} initial={company.research} />}
      <section className="space-y-3" aria-labelledby="company-contacts">
        <h2 id="company-contacts" className="text-base font-semibold">
          Contacts ({company.contactsCount})
        </h2>
        {company.contacts.length ? (
          <DataTable
            columns={contactColumns}
            rows={company.contacts}
            caption="Contacts at this company"
            href={(c) => href(`contacts/${c.id}`)}
          />
        ) : (
          <EmptyState
            icon={Users}
            title="No contacts yet"
            description="Contacts at this company appear here once found."
          />
        )}
        {company.contactsCount > company.contacts.length && (
          <Button variant="outline" className="min-h-11 sm:min-h-9" asChild>
            <Link href={`${href('contacts')}?companyId=${company.id}`}>
              View all {company.contactsCount} contacts
            </Link>
          </Button>
        )}
      </section>
      <EditCompanyDialog company={company} open={editing} onOpenChange={setEditing} />
    </div>
  );
}

// ------------------------------------------------------------------ contacts

const contactColumns: Column<ContactItem>[] = [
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

export function ContactDetailView({ contact }: { contact: ContactDetail }) {
  const { href } = useWorkspace();
  const canEdit = useCan('contacts.edit');
  const [editing, setEditing] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const name = contact.fullName ?? contact.email ?? 'Contact';
  const excluded = contact.status !== 'ACTIVE';
  useRefreshWhile(contact.verificationPending || contact.emailSearchPending);
  return (
    <div className="space-y-6">
      <PageHeader
        title={name}
        description={
          [contact.title, contact.company?.name].filter(Boolean).join(' · ') || undefined
        }
        back={{ href: href('contacts'), label: 'Contacts' }}
        actions={
          <>
            {excluded && <StatusBadge status={contact.status} />}
            {!excluded &&
              (contact.email ? (
                <EnrichmentButton
                  kind="verify"
                  ids={[contact.id]}
                  label={contact.verificationPending ? 'Verifying…' : 'Verify email'}
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  disabled={contact.verificationPending}
                />
              ) : (
                <EnrichmentButton
                  kind="find-email"
                  ids={[contact.id]}
                  label={contact.emailSearchPending ? 'Finding email…' : 'Find email'}
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  disabled={contact.emailSearchPending}
                />
              ))}
            {canEdit && (
              <Button
                variant="outline"
                className="min-h-11 sm:min-h-9"
                onClick={() => setListOpen(true)}
              >
                <ListChecks aria-hidden /> Add to list
              </Button>
            )}
            <RecordActions
              resource="contacts"
              id={contact.id}
              name={name}
              excluded={excluded}
              onEdit={() => setEditing(true)}
            />
            {!contact.deletedAt && (
              <LogMeetingButton target={{ contactId: contact.id }} variant="outline" />
            )}
            <EnrollButton source={{ kind: 'contacts', contactIds: [contact.id] }} what={name} />
          </>
        }
      />
      {contact.suppressed && (
        <p className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm">
          <SuppressedBadge />
          This address or its domain is on the suppression list, so it is never emailed or charged
          for.
        </p>
      )}
      {excluded && (
        <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
          Do not contact: campaigns skip this person.
          {contact.doNotContactReason ? ` Reason: ${contact.doNotContactReason}` : ''}
        </p>
      )}
      <div className="grid-cols-1 grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="text-base">Contact</CardTitle>
          </CardHeader>
          <CardContent>
            <DetailList
              items={[
                {
                  label: 'Email',
                  value: contact.email ? <span className="break-all">{contact.email}</span> : null,
                },
                {
                  label: 'Email status',
                  value: (
                    <span className="flex flex-col items-start gap-1">
                      <EmailStatusBadge
                        status={contact.emailStatus}
                        pending={contact.verificationPending || contact.emailSearchPending}
                        pendingLabel={contact.emailSearchPending ? 'Finding email…' : 'Verifying…'}
                        showHint
                      />
                      {(contact.verification || contact.emailConfidence !== null) && (
                        <span className="text-xs text-muted-foreground">
                          {[
                            contact.emailConfidence !== null
                              ? `Found by the email finder · ${contact.emailConfidence}% confidence`
                              : null,
                            contact.verification
                              ? `Checked ${formatRelative(contact.verification.checkedAt)}`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      )}
                    </span>
                  ),
                },
                { label: 'Seniority', value: humanize(contact.seniority) },
                {
                  label: 'Country',
                  value: (
                    <span className="flex flex-col items-start gap-1">
                      <span className="flex flex-wrap items-center gap-2">
                        {contact.country ? countryName(contact.country) : 'Unknown'}
                        <CountryPolicyBadge status={contact.countryPolicy.status} />
                      </span>
                      {contact.countryPolicy.note && (
                        <span className="text-xs text-muted-foreground">
                          {contact.countryPolicy.note}
                        </span>
                      )}
                    </span>
                  ),
                },
                { label: 'Time zone', value: contact.timezone },
                {
                  label: 'LinkedIn',
                  value: contact.linkedinUrl ? (
                    <a
                      href={contact.linkedinUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-11 items-center break-all underline sm:min-h-0"
                    >
                      Profile
                    </a>
                  ) : null,
                },
                {
                  label: 'Company',
                  value: contact.company ? (
                    <Link
                      className="inline-flex min-h-11 items-center underline sm:min-h-0"
                      href={href(`companies/${contact.company.id}`)}
                    >
                      {contact.company.name}
                    </Link>
                  ) : null,
                },
              ]}
            />
          </CardContent>
        </Card>
        <LeadScoresCard contactId={contact.id} leads={contact.leads} />
      </div>
      <div className="grid-cols-1 grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Activity</CardTitle>
          </CardHeader>
          <CardContent>
            {contact.activity.length === 0 ? (
              <p className="text-sm text-muted-foreground">No activity yet.</p>
            ) : (
              <ol className="space-y-3 border-l pl-4">
                {contact.activity.map((a) => (
                  <li key={a.id} className="relative text-sm">
                    <span
                      className="absolute top-1.5 -left-[21px] size-2 rounded-full bg-brand"
                      aria-hidden
                    />
                    <span className="font-medium">{humanize(a.type)}</span>
                    <span className="block text-xs text-muted-foreground">
                      {formatDateTime(a.occurredAt)}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </CardContent>
        </Card>
        <DataSourcesCard
          rows={contact.provenance}
          summary={
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-md bg-muted/50 p-3 text-sm">
              <dt className="text-muted-foreground">Collected</dt>
              <dd>
                {RECORD_SOURCE_LABEL[contact.source] ?? humanize(contact.source)},{' '}
                {formatDate(contact.createdAt)}
              </dd>
              <dt className="text-muted-foreground">Lawful basis</dt>
              <dd>{humanize(contact.lawfulBasis)}</dd>
            </dl>
          }
        />
      </div>
      <EditContactDialog contact={contact} open={editing} onOpenChange={setEditing} />
      <AddToListDialog
        open={listOpen}
        onOpenChange={setListOpen}
        target={{ contactIds: [contact.id] }}
        onDone={() => undefined}
      />
    </div>
  );
}

// ------------------------------------------------------------------ lead lists (SCO-05 basics)

const listForm = z.object({
  name: z.string().trim().min(1, 'Enter a list name.').max(100),
  description: z.string().trim().max(500),
});
type ListForm = z.infer<typeof listForm>;

function LeadListDialog({
  open,
  onOpenChange,
  list,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  list?: { id: string; name: string; description: string | null };
}) {
  const { base, href, membership } = useWorkspace();
  const router = useRouter();
  const qc = useQueryClient();
  const form = useForm<ListForm>({
    resolver: zodResolver(listForm),
    mode: 'onBlur',
    values: { name: list?.name ?? '', description: list?.description ?? '' },
  });
  const errors = form.formState.errors;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{list ? 'Rename list' : 'New lead list'}</DialogTitle>
          <DialogDescription>Lists group leads so you can enroll them together.</DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={form.handleSubmit(async (v) => {
            try {
              const saved = await api(
                list ? `${base}/lead-lists/${list.id}` : `${base}/lead-lists`,
                LeadListSchema,
                {
                  method: list ? 'PATCH' : 'POST',
                  body: { name: v.name, description: v.description || null },
                },
              );
              void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
              toast.success(list ? 'List saved.' : 'List created.');
              onOpenChange(false);
              form.reset();
              if (list) router.refresh();
              else router.push(href(`lead-lists/${saved.id}`));
            } catch (error) {
              applyApiError(error, form.setError, ['name', 'description']);
            }
          })}
        >
          <Field label="Name" error={errors.name?.message}>
            {(p) => <Input {...p} maxLength={100} {...form.register('name')} />}
          </Field>
          <Field label="Description (optional)" error={errors.description?.message}>
            {(p) => <Input {...p} maxLength={500} {...form.register('description')} />}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton pending={form.formState.isSubmitting}>
              {list ? 'Save' : 'Create list'}
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function NewListButton({ variant = 'default' }: { variant?: 'default' | 'outline' }) {
  const canEdit = useCan('contacts.edit');
  const [open, setOpen] = useState(false);
  if (!canEdit) return null;
  return (
    <>
      <Button variant={variant} className="min-h-11 sm:min-h-9" onClick={() => setOpen(true)}>
        <Plus aria-hidden /> New list
      </Button>
      <LeadListDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

export function LeadListsView({ initial }: { initial: Initial<LeadListItem> }) {
  const { href } = useWorkspace();
  const query = useWorkspaceList('lead-lists', LeadListItemSchema, {}, { ...initial, params: {} });
  return (
    <div className="space-y-6">
      <PageHeader
        title="Lead Lists"
        description="Group leads to enroll them in campaigns together."
        actions={<NewListButton />}
      />
      <ListBody
        query={query}
        caption="Lead lists"
        href={(l: LeadListItem) => href(`lead-lists/${l.id}`)}
        filtered={false}
        onClear={() => undefined}
        empty={
          <EmptyState
            icon={ListChecks}
            title="Lists you create will appear here"
            description="Save leads into lists to reuse them across campaigns. Add contacts from the Contacts page."
            action={<NewListButton />}
          />
        }
        columns={[
          { key: 'name', header: 'List', mobile: 'title', cell: (l) => l.name },
          {
            key: 'desc',
            header: 'Description',
            mobile: 'subtitle',
            priority: 2,
            cell: (l) => <span className="text-muted-foreground">{l.description ?? '—'}</span>,
          },
          {
            key: 'members',
            header: 'Leads',
            align: 'right',
            mobile: 'meta',
            cell: (l) => `${l.membersCount} leads`,
          },
          {
            key: 'created',
            header: 'Created',
            align: 'right',
            priority: 3,
            cell: (l) => formatDate(l.createdAt),
          },
        ]}
      />
    </div>
  );
}

export function LeadListDetailView({ list }: { list: LeadListDetail }) {
  const { base, href, membership } = useWorkspace();
  const router = useRouter();
  const qc = useQueryClient();
  const canEdit = useCan('contacts.edit');
  const selection = useSelection();
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const ids = [...selection.selected];
  const remove = useMutation({
    mutationFn: () =>
      api(`${base}/lead-lists/${list.id}/members/remove`, RemovedCountSchema, {
        method: 'POST',
        body: { leadIds: ids },
      }),
    onSuccess: (r) => {
      toast.success(`${r.removed} ${r.removed === 1 ? 'lead' : 'leads'} removed from the list.`);
      selection.clear();
      void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
      router.refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const del = useMutation({
    mutationFn: () => api(`${base}/lead-lists/${list.id}`, null, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('List deleted. Its leads and contacts are kept.');
      void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
      router.push(href('lead-lists'));
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <div className="space-y-6 pb-44 sm:pb-0">
      <PageHeader
        title={list.name}
        description={list.description ?? `${list.membersCount} leads`}
        back={{ href: href('lead-lists'), label: 'Lead Lists' }}
        actions={
          <>
            {canEdit && (
              <>
                <Button
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  onClick={() => setRenaming(true)}
                >
                  <Pencil aria-hidden /> Rename
                </Button>
                <Button
                  variant="outline"
                  className="min-h-11 text-destructive-text sm:min-h-9"
                  onClick={() => setDeleting(true)}
                >
                  <Trash2 aria-hidden /> Delete
                </Button>
                {list.leads.length > 0 && <SelectToggle selection={selection} />}
              </>
            )}
            {list.leads.length > 0 && (
              <EnrollButton
                source={{ kind: 'list', leadListId: list.id }}
                what="this list"
                label="Enroll list in campaign"
              />
            )}
          </>
        }
      />
      {list.leads.length === 0 ? (
        <EmptyState
          icon={ListChecks}
          title="This list is empty"
          description="Select contacts on the Contacts page and choose Add to list."
          action={
            <Button variant="outline" className="min-h-11 sm:min-h-9" asChild>
              <Link href={href('contacts')}>Open Contacts</Link>
            </Button>
          }
        />
      ) : (
        <DataTable
          columns={leadColumns}
          rows={list.leads}
          caption={`Leads in ${list.name}`}
          href={(l) => href(`contacts/${l.contact.id}`)}
          {...(canEdit
            ? {
                selection: {
                  ...selection,
                  label: (l: LeadItem) => l.contact.fullName ?? l.contact.email ?? 'Unnamed lead',
                },
              }
            : {})}
        />
      )}
      <BulkBar count={ids.length} onClear={selection.clear}>
        <Button
          size="sm"
          variant="outline"
          className="min-h-11 sm:min-h-8"
          disabled={remove.isPending}
          onClick={() => remove.mutate()}
        >
          <X aria-hidden /> Remove from list
        </Button>
      </BulkBar>
      <LeadListDialog open={renaming} onOpenChange={setRenaming} list={list} />
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${list.name}?`}
        consequence="The list is removed. Its leads and contacts are kept."
        confirmLabel="Delete list"
        pending={del.isPending}
        onConfirm={() => del.mutate()}
      />
    </div>
  );
}

// ------------------------------------------------------------------ ICP builder

export function IcpView({ data }: { data: IcpOverview }) {
  const { href } = useWorkspace();
  const canEdit = useCan('business.edit');
  return (
    <div className="space-y-6">
      <PageHeader
        title="Project docs"
        description="What the agent knows about your business: your website analysis, offer and ideal customer profiles (ICPs)."
        actions={
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" className="min-h-11 sm:min-h-9" asChild>
              <Link href={href('business-profiles')}>All businesses</Link>
            </Button>
            {canEdit && (
              <Button variant="outline" className="min-h-11 sm:min-h-9" asChild>
                <Link href={href('business-profiles/new')}>
                  <Plus aria-hidden /> Add business
                </Link>
              </Button>
            )}
          </div>
        }
      />
      {data.profiles.length === 0 ? (
        <EmptyState
          icon={Target}
          title="Your business profiles will appear here"
          description="The guided setup adds your website, reviews what the agent learned and picks who you sell to. About 5 minutes."
          action={
            canEdit ? (
              <Button className="min-h-11 sm:min-h-9" asChild>
                <Link href={href('onboarding')}>Start guided setup</Link>
              </Button>
            ) : undefined
          }
        />
      ) : (
        data.profiles.map((p) => (
          <section key={p.id} className="space-y-3" aria-labelledby={`bp-${p.id}`}>
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={`bp-${p.id}`} className="text-base font-semibold">
                {p.name}
              </h2>
              <span className="text-sm text-muted-foreground">{p.domain}</span>
              <StatusBadge
                status={p.status}
                label={p.status === 'READY' ? 'Confirmed' : undefined}
              />
              <Button
                variant="outline"
                size="sm"
                className="min-h-11 sm:ml-auto sm:min-h-8"
                asChild
              >
                <Link href={href(`business-profiles/${p.id}`)}>
                  {p.status === 'DRAFT' ? 'Review profile' : 'Open profile'}
                </Link>
              </Button>
            </div>
            {p.summary && <p className="max-w-3xl text-sm text-muted-foreground">{p.summary}</p>}
            <ProfileIcpsSection profileId={p.id} profileStatus={p.status} />
          </section>
        ))
      )}
    </div>
  );
}
