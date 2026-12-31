'use client';

import { StepLoading } from '@/components/lazy-dialog';
import dynamic from 'next/dynamic';
import { lazyDialog } from '@/components/lazy-dialog';
import {
  SUPPRESSION_REASONS,
  type SuppressionItem,
  SuppressionItemSchema,
  type SuppressionKind,
  type SuppressionReason,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@lga/ui/components/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@lga/ui/components/tooltip';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Ban, FileLock2, Plus, ShieldCheck, Trash2, Upload } from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { type Column, DataTable, LoadMore } from '@/components/data-table';
import { FilterPills, PageHeader, SearchInput } from '@/components/data';
import { LocalTime } from '@/components/local-time';
import {
  ConfirmDialog,
  EmptyState,
  ErrorPanel,
  PermissionPanel,
  TableSkeleton,
} from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useWorkspaceList } from '@/lib/use-list';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { SUPPRESSION_REASON_LABEL } from './suppression-labels';

// Not rendered on the server: its buttons would be there before the code that answers a click.
const DataRequestsTab = dynamic(() => import('./dsar-list').then((m) => m.DataRequestsTab), {
  ssr: false,
  loading: StepLoading,
});
const CountryPolicyTab = dynamic(
  () => import('./country-policy-tab').then((m) => m.CountryPolicyTab),
  { ssr: false, loading: StepLoading },
);
const UploadDialog = lazyDialog(() => import('./suppression-upload').then((m) => m.UploadDialog));
const AddSuppressionDialog = lazyDialog(() =>
  import('./add-suppression').then((m) => m.AddSuppressionDialog),
);

const SOURCE_LABEL: Record<string, string> = {
  manual: 'Added by hand',
  csv: 'CSV upload',
  email_verification: 'Email check',
  unsubscribe: 'Unsubscribe link',
  complaint: 'Spam complaint',
  bounce: 'Bounce',
  dsar: 'Data request',
};

function RemoveButton({ item, onRemove }: { item: SuppressionItem; onRemove: () => void }) {
  const label = `Remove ${item.email ?? item.domain ?? 'entry'}`;
  if (item.protected) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-disabled="true"
            aria-label={`${label} (not allowed)`}
            onClick={(e) => e.preventDefault()}
            className="size-11 cursor-not-allowed opacity-50 sm:size-9"
          >
            <Trash2 aria-hidden />
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          Records an opt-out or a data request, so it stays on the list.
        </TooltipContent>
      </Tooltip>
    );
  }
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={label}
      onClick={onRemove}
      className="size-11 sm:size-9"
    >
      <Trash2 aria-hidden />
    </Button>
  );
}

function SuppressionsTab() {
  const { base, membership } = useWorkspace();
  const queryClient = useQueryClient();
  const [q, setQ] = useState('');
  const [kind, setKind] = useState<SuppressionKind | ''>('');
  const [reason, setReason] = useState<SuppressionReason | ''>('');
  const [adding, setAdding] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [removing, setRemoving] = useState<SuppressionItem | null>(null);
  const params = { q: q || undefined, kind: kind || undefined, reason: reason || undefined };
  const list = useWorkspaceList('suppressions', SuppressionItemSchema, params);
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ['ws', membership.workspace.id, 'suppressions'] });

  const remove = useMutation({
    mutationFn: (item: SuppressionItem) =>
      api(`${base}/suppressions/${item.id}`, null, { method: 'DELETE' }),
    onSuccess: async () => {
      toast.success('Removed from the suppression list');
      setRemoving(null);
      await refresh();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const columns: Column<SuppressionItem>[] = [
    {
      key: 'value',
      header: 'Address or domain',
      mobile: 'title',
      cell: (s) =>
        s.hashedOnly ? (
          <span className="text-muted-foreground italic">Hidden address (erased)</span>
        ) : (
          <span className="break-all">{s.email ?? s.domain}</span>
        ),
    },
    {
      key: 'kind',
      header: 'Type',
      priority: 2,
      cell: (s) => (s.kind === 'DOMAIN' ? 'Domain' : 'Email'),
    },
    {
      key: 'reason',
      header: 'Reason',
      mobile: 'meta',
      cell: (s) => (
        <Badge variant="outline" className="font-medium">
          {SUPPRESSION_REASON_LABEL[s.reason]}
        </Badge>
      ),
    },
    {
      key: 'source',
      header: 'Source',
      priority: 3,
      cell: (s) => (
        <span className="text-muted-foreground">
          {s.sourceType ? (SOURCE_LABEL[s.sourceType] ?? s.sourceType) : '—'}
          {s.note ? ` · ${s.note}` : ''}
        </span>
      ),
    },
    {
      key: 'added',
      header: 'Added',
      mobile: 'subtitle',
      cell: (s) => <LocalTime iso={s.createdAt} className="text-muted-foreground" />,
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      mobile: 'meta',
      cell: (s) => <RemoveButton item={s} onRemove={() => setRemoving(s)} />,
    },
  ];

  const filtered = Boolean(q || kind || reason);
  const actions = (
    <>
      <Button variant="outline" onClick={() => setUploading(true)} className="min-h-11 sm:min-h-9">
        <Upload aria-hidden /> Upload CSV
      </Button>
      <Button onClick={() => setAdding(true)} className="min-h-11 sm:min-h-9">
        <Plus aria-hidden /> Add
      </Button>
    </>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
          <SearchInput value={q} onChange={setQ} placeholder="Search addresses and domains" />
          <FilterPills<SuppressionKind>
            label="Type"
            options={[
              { value: '', label: 'All' },
              { value: 'EMAIL', label: 'Addresses' },
              { value: 'DOMAIN', label: 'Domains' },
            ]}
            value={kind}
            onChange={setKind}
          />
          <Select
            value={reason || 'ALL'}
            onValueChange={(v) => setReason(v === 'ALL' ? '' : (v as SuppressionReason))}
          >
            <SelectTrigger className="min-h-11 w-full sm:min-h-9 sm:w-48" aria-label="Reason">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">All reasons</SelectItem>
              {SUPPRESSION_REASONS.map((r) => (
                <SelectItem key={r} value={r}>
                  {SUPPRESSION_REASON_LABEL[r]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-wrap gap-2">{actions}</div>
      </div>

      {list.isPending ? (
        <TableSkeleton rows={5} columns={5} />
      ) : list.isError ? (
        <ErrorPanel error={list.error} onRetry={() => void list.refetch()} />
      ) : list.rows.length === 0 ? (
        filtered ? (
          <EmptyState
            icon={Ban}
            title="No matching entries"
            description="Try another search or clear the filters."
            action={
              <Button
                variant="outline"
                onClick={() => {
                  setQ('');
                  setKind('');
                  setReason('');
                }}
              >
                Clear filters
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon={Ban}
            title="No suppressed addresses or domains yet"
            description="Add customers, competitors or anyone who asked not to be contacted. Opt-outs and invalid addresses are added automatically."
            action={<Button onClick={() => setAdding(true)}>Add an entry</Button>}
            secondary={
              <Button variant="outline" onClick={() => setUploading(true)}>
                Upload CSV
              </Button>
            }
          />
        )
      ) : (
        <DataTable
          columns={columns}
          rows={list.rows}
          caption="Suppression list"
          footer={
            <LoadMore
              hasMore={list.hasNextPage}
              loading={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            />
          }
        />
      )}

      <AddSuppressionDialog open={adding} onOpenChange={setAdding} onAdded={refresh} />
      <UploadDialog open={uploading} onOpenChange={setUploading} onUploaded={refresh} />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => o || setRemoving(null)}
        title="Remove from the suppression list?"
        consequence={`${removing?.email ?? removing?.domain ?? 'This entry'} can be added as a contact and emailed again.`}
        confirmLabel="Remove"
        pending={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing)}
      />
    </div>
  );
}

// ------------------------------------------------------------------ page

const TABS = ['suppressions', 'countries', 'requests'] as const;
type Tab = (typeof TABS)[number];

export function ComplianceView() {
  const { href } = useWorkspace();
  const canManage = useCan('compliance.manage');
  const pathname = usePathname();
  const search = useSearchParams();
  const tab = (TABS as readonly string[]).includes(search.get('tab') ?? '')
    ? (search.get('tab') as Tab)
    : 'suppressions';
  return (
    <div className="space-y-6">
      <PageHeader
        title="Compliance"
        description="Who must never be contacted, where your outreach is allowed, and people's requests about their data."
        back={{ href: href('settings'), label: 'Settings' }}
      />
      {!canManage ? (
        <PermissionPanel what="compliance settings" />
      ) : (
        <Tabs
          value={tab}
          onValueChange={(v) => window.history.replaceState(null, '', `${pathname}?tab=${v}`)}
        >
          {/* Three tabs: wrap on phones so none hides behind a scroll. */}
          <TabsList className="h-auto flex-wrap sm:h-9 sm:flex-nowrap">
            <TabsTrigger value="suppressions">
              <Ban aria-hidden /> Suppression list
            </TabsTrigger>
            <TabsTrigger value="countries">
              <ShieldCheck aria-hidden /> Country policy
            </TabsTrigger>
            <TabsTrigger value="requests">
              <FileLock2 aria-hidden /> Data requests
            </TabsTrigger>
          </TabsList>
          <TabsContent value="suppressions" className="pt-2">
            <SuppressionsTab />
          </TabsContent>
          <TabsContent value="countries" className="pt-2">
            <CountryPolicyTab />
          </TabsContent>
          <TabsContent value="requests" className="pt-2">
            <DataRequestsTab />
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}
