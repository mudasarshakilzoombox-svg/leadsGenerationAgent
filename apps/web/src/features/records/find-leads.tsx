'use client';

import {
  BULK_MAX_IDS,
  type DiscoveryRunPage,
  type ImportPage,
  type LEAD_SORTS,
  type LeadItem,
  LeadItemSchema,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { ListChecks, Search } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { FilterPills, PageHeader, SearchInput } from '@/components/data';
import { ContactsLimitNotice } from '@/components/limits';
import { EmptyState } from '@/components/states';
import { DiscoveryRunsSection, RunDiscoveryLink } from '../discovery-runs';
import { ImportCsvLink, ImportsSection } from '../import-list';
import { BulkBar, SelectToggle, useSelection } from './selection';
import { useWorkspaceList } from '@/lib/use-list';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { Initial, ListBody } from './list-body';
import { leadColumns } from './lead-columns';
import { lazyDialog } from '@/components/lazy-dialog';

const AddToListDialog = lazyDialog(() => import('./add-to-list').then((m) => m.AddToListDialog));

type LeadSort = (typeof LEAD_SORTS)[number];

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
    <div className="space-y-6 pb-44 sm:pb-0">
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
          onClick={() => setListOpen(true)}
        >
          <ListChecks aria-hidden /> Add to list
        </Button>
        {ids.length > BULK_MAX_IDS && (
          <span className="text-xs text-muted-foreground">Select at most {BULK_MAX_IDS} leads</span>
        )}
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
