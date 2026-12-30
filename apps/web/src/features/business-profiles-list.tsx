'use client';

// PRD BIZ-06 (P1.2): the workspace's businesses against the plan limit, with archive (frees a
// slot, with Undo) and restore. Cards on mobile, a table from md (PRD §10).
import {
  type BusinessProfileList,
  type BusinessProfileListItem,
  BusinessProfileListSchema,
  BusinessProfileDetailSchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent } from '@lga/ui/components/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@lga/ui/components/misc';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Archive, Briefcase, Plus, RotateCcw } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { FilterPills, Meter, PageHeader, StatusBadge } from '@/components/data';
import {
  ConfirmDialog,
  EmptyState,
  ErrorPanel,
  LimitReachedPanel,
  TableSkeleton,
} from '@/components/states';
import { api } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatRelative } from '@/lib/format';
import { Can, useCan, useWorkspace } from '@/lib/workspace-context';

type View = 'active' | 'archived';

export function BusinessProfilesListView({ initial }: { initial: BusinessProfileList }) {
  const { base, href, membership } = useWorkspace();
  const canEdit = useCan('business.edit');
  const router = useRouter();
  const queryClient = useQueryClient();
  const [view, setView] = useState<View>('active');
  const [confirm, setConfirm] = useState<BusinessProfileListItem | null>(null);
  const [limit, setLimit] = useState<{ used: number; limit: number } | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const key = ['ws', membership.workspace.id, 'business-profiles', view];
  const query = useQuery({
    queryKey: key,
    queryFn: () =>
      api(`${base}/business-profiles?archived=${view === 'archived'}`, BusinessProfileListSchema),
    ...(view === 'active' ? { initialData: initial } : {}),
    staleTime: 10_000,
  });
  const usage = query.data?.usage ?? initial.usage;
  const full = usage.used >= usage.limit;

  const refresh = async () => {
    await queryClient.invalidateQueries({
      queryKey: ['ws', membership.workspace.id, 'business-profiles'],
    });
    router.refresh();
  };

  const act = async (
    item: BusinessProfileListItem,
    action: 'archive' | 'unarchive',
    rowVersion = item.rowVersion,
  ) => {
    setPending(item.id);
    try {
      const next = await api(
        `${base}/business-profiles/${item.id}/${action}`,
        BusinessProfileDetailSchema,
        { method: 'POST', headers: { 'If-Match': `W/"${rowVersion}"` } },
      );
      setConfirm(null);
      await refresh();
      if (action === 'archive')
        toast.success(`${item.name} archived`, {
          action: {
            label: 'Undo',
            onClick: () =>
              void act({ ...item, rowVersion: next.rowVersion }, 'unarchive', next.rowVersion),
          },
        });
      else toast.success(`${item.name} restored`);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'QUOTA_EXCEEDED') {
        setLimit((error.extensions.limit as { used: number; limit: number } | undefined) ?? usage);
      } else toast.error(errorMessage(error));
    } finally {
      setPending(null);
    }
  };

  const addButton = (
    <Can permission="business.edit">
      {full ? null : (
        <Button className="min-h-11 sm:min-h-9" asChild>
          <Link href={href('business-profiles/new')}>
            <Plus aria-hidden /> Add business
          </Link>
        </Button>
      )}
    </Can>
  );

  const rows = query.data?.data ?? [];
  const actions = (item: BusinessProfileListItem) =>
    canEdit ? (
      view === 'active' ? (
        <Button
          variant="ghost"
          size="sm"
          className="min-h-11 sm:min-h-8"
          disabled={pending === item.id}
          onClick={() => setConfirm(item)}
        >
          <Archive aria-hidden /> Archive<span className="sr-only"> {item.name}</span>
        </Button>
      ) : (
        <Button
          variant="outline"
          size="sm"
          className="min-h-11 sm:min-h-8"
          disabled={pending === item.id}
          onClick={() => void act(item, 'unarchive')}
        >
          <RotateCcw aria-hidden /> Restore<span className="sr-only"> {item.name}</span>
        </Button>
      )
    ) : null;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Businesses"
        description="Each business has its own website analysis, offerings, brand voice, ICPs and campaigns."
        actions={addButton}
      />
      <Card>
        <CardContent>
          <Meter label="Businesses on your plan" used={usage.used} limit={usage.limit} />
        </CardContent>
      </Card>
      {full && canEdit && view === 'active' && (
        <LimitReachedPanel
          label="Business profile"
          used={usage.used}
          limit={usage.limit}
          isOwner={membership.roleKey === 'OWNER'}
          upgradeHref={`/${membership.workspace.slug}/billing#plans`}
        />
      )}
      <FilterPills<View>
        label="Show"
        options={[
          { value: 'active', label: 'Active' },
          { value: 'archived', label: 'Archived' },
        ]}
        value={view}
        onChange={(v) => setView(v || 'active')}
      />

      {query.isError ? (
        <ErrorPanel onRetry={() => void query.refetch()} />
      ) : query.isPending ? (
        <TableSkeleton rows={3} columns={5} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Briefcase}
          title={view === 'active' ? 'No businesses yet' : 'No archived businesses'}
          description={
            view === 'active'
              ? 'Add your website so the agent learns what you sell and who buys it.'
              : 'Archived businesses appear here. Restore one to work on it again.'
          }
          {...(view === 'active'
            ? {
                action: (
                  <Can permission="business.edit">
                    <Button className="min-h-11 sm:min-h-9" asChild>
                      <Link href={href('onboarding')}>Start guided setup</Link>
                    </Button>
                  </Can>
                ),
              }
            : {})}
        />
      ) : (
        <>
          <ul className="space-y-3 md:hidden" aria-label="Businesses">
            {rows.map((item) => (
              <li key={item.id}>
                <Card className="gap-3 py-4">
                  <CardContent className="space-y-2 px-4">
                    <div className="flex items-start justify-between gap-2">
                      <Link
                        href={href(`business-profiles/${item.id}`)}
                        className="min-h-11 font-medium underline-offset-2 hover:underline"
                      >
                        {item.name}
                        <span className="block text-sm font-normal text-muted-foreground">
                          {item.domain}
                        </span>
                      </Link>
                      <StatusBadge
                        status={item.status}
                        label={item.status === 'READY' ? 'Confirmed' : undefined}
                      />
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {item.offeringsCount} offering{item.offeringsCount === 1 ? '' : 's'} ·{' '}
                      {item.lastAnalyzedAt
                        ? `analysed ${formatRelative(item.lastAnalyzedAt)}`
                        : 'not analysed yet'}
                    </p>
                    {actions(item)}
                  </CardContent>
                </Card>
              </li>
            ))}
          </ul>
          <div className="hidden rounded-lg border md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Business</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Offerings</TableHead>
                  <TableHead>Last analysed</TableHead>
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((item) => (
                  <TableRow key={item.id}>
                    <TableCell>
                      <Link
                        href={href(`business-profiles/${item.id}`)}
                        className="font-medium underline-offset-2 hover:underline"
                      >
                        {item.name}
                      </Link>
                      <span className="block text-xs text-muted-foreground">{item.domain}</span>
                    </TableCell>
                    <TableCell>
                      <StatusBadge
                        status={item.status}
                        label={item.status === 'READY' ? 'Confirmed' : undefined}
                      />
                    </TableCell>
                    <TableCell className="tabular">{item.offeringsCount}</TableCell>
                    <TableCell className="text-muted-foreground">
                      {item.lastAnalyzedAt ? formatRelative(item.lastAnalyzedAt) : 'Not yet'}
                    </TableCell>
                    <TableCell className="text-right">{actions(item)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </>
      )}

      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(o) => !o && setConfirm(null)}
        title={`Archive ${confirm?.name ?? 'business'}?`}
        consequence="It becomes read-only and frees a slot on your plan. You can restore it later while you have a free slot."
        confirmLabel="Archive"
        onConfirm={() => confirm && void act(confirm, 'archive')}
        pending={pending !== null}
      />
      {limit && (
        <ConfirmDialog
          open
          onOpenChange={() => setLimit(null)}
          title="No free business slot"
          consequence={`Your plan includes ${limit.limit} businesses and all are in use. Archive another business or upgrade to restore this one.`}
          confirmLabel="OK"
          onConfirm={() => setLimit(null)}
          destructive={false}
        />
      )}
    </div>
  );
}
