'use client';

import {
  type CreditBalance,
  CreditBalanceSchema,
  type CreditHistoryItem,
  type CreditHistoryPage,
  CreditHistoryPageSchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Coins, Loader2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { type Column, DataTable, Meter, StatusBadge } from '@/components/data';
import { useHydrated } from '@/components/forms';
import { EmptyState, ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { formatDate, humanize } from '@/lib/format';
import { useWorkspace } from '@/lib/workspace-context';

/**
 * PRD BIL-03 (P2.2, ADR-0046): credits available now, credits held by running work, the grants
 * in the order they are spent, and the credit history.
 */

export const formatCredits = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 1 });

const SOURCE_LABEL: Record<CreditBalance['grants'][number]['source'], string> = {
  TRIAL: 'Trial credits',
  PLAN: 'Plan credits',
  PACK: 'Credit pack',
  ADJUSTMENT: 'Adjustment',
};

const RELEASE_LABEL: Record<string, string> = {
  FAILED: 'Not charged: the work failed',
  CANCELLED: 'Not charged: nothing changed',
  NOT_STARTED: 'Not charged: not started',
  RECONCILER_TIMEOUT: 'Not charged: timed out',
};

/** Product names for the credit actions (PRD §8.4); unknown keys fall back to humanize. */
const ACTION_LABEL: Record<string, string> = {
  VERIFICATION: 'Email verification',
  AI_DRAFT: 'AI draft',
  AI_REPLY: 'AI suggested reply',
  RESEARCH: 'Research',
  WEBSITE_ANALYSIS: 'Website analysis',
  ICP_GENERATION: 'ICP generation',
  SCORE_ADJUST: 'Score adjustment',
  DISCOVERY_CONTACT: 'Lead found by discovery',
  EMAIL_FINDER: 'Email found',
  COMPANY_ENRICHMENT: 'Company details filled',
  ADJUSTMENT_ADDED: 'Added by Support',
  ADJUSTMENT_REMOVED: 'Removed by Support',
};

export const creditActionLabel = (action: string): string =>
  ACTION_LABEL[action] ?? humanize(action);

const STATUS_LABEL: Record<CreditHistoryItem['status'], string> = {
  RESERVED: 'Held',
  SETTLED: 'Charged',
  RELEASED: 'Not charged',
};

export function useCreditBalance(initialData?: CreditBalance) {
  const { membership } = useWorkspace();
  return useQuery({
    queryKey: ['ws', membership.workspace.id, 'credits'],
    queryFn: () =>
      api(`/workspaces/${membership.workspace.id}/billing/credits`, CreditBalanceSchema),
    ...(initialData ? { initialData } : {}),
    staleTime: 60_000,
  });
}

const historyColumns: Column<CreditHistoryItem>[] = [
  {
    key: 'action',
    header: 'Action',
    cell: (row) => (
      <>
        {row.action ? creditActionLabel(row.action) : 'Credits'}
        {row.note && (
          <span className="block font-normal whitespace-normal text-muted-foreground">
            {row.note}
          </span>
        )}
      </>
    ),
    mobile: 'title',
  },
  {
    key: 'credits',
    header: 'Credits',
    align: 'right',
    cell: (row) => (
      <span className="tabular">
        {row.status === 'RELEASED'
          ? '0'
          : `${row.action === 'ADJUSTMENT_ADDED' ? '+' : '−'}${formatCredits(row.credits)}`}
      </span>
    ),
    mobile: 'meta',
  },
  {
    key: 'status',
    header: 'Status',
    cell: (row) => (
      <span title={row.releaseReason ? RELEASE_LABEL[row.releaseReason] : undefined}>
        {row.action?.startsWith('ADJUSTMENT_') ? 'Done' : STATUS_LABEL[row.status]}
      </span>
    ),
    mobile: 'subtitle',
  },
  {
    key: 'date',
    header: 'Date',
    priority: 2,
    cell: (row) => formatDate(row.createdAt),
    mobile: 'meta',
  },
];

export function CreditsSection({
  initialBalance,
  initialHistory,
  action,
}: {
  initialBalance: CreditBalance;
  initialHistory: CreditHistoryPage;
  /** Buying credits, on the Billing page. */
  action?: ReactNode;
}) {
  const { membership } = useWorkspace();
  const balance = useCreditBalance(initialBalance);
  const history = useInfiniteQuery({
    queryKey: ['ws', membership.workspace.id, 'credits', 'history'],
    queryFn: ({ pageParam }) =>
      api(
        `/workspaces/${membership.workspace.id}/billing/credits/history?limit=25${
          pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''
        }`,
        CreditHistoryPageSchema,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    initialData: { pages: [initialHistory], pageParams: [null] },
    staleTime: 60_000,
  });
  // The shell's banner reads the same cache and may already hold a newer balance: the first render
  // has to match the server's.
  const hydrated = useHydrated();
  const data = (hydrated ? balance.data : null) ?? initialBalance;
  const rows = history.data?.pages.flatMap((p) => p.data) ?? [];

  return (
    <section className="space-y-3" aria-labelledby="credits">
      <h2 id="credits" className="text-base font-semibold">
        Credits
      </h2>
      <div className="grid-cols-1 grid gap-6 lg:grid-cols-3">
        <Card className="gap-4">
          <CardHeader>
            <CardDescription>Available now</CardDescription>
            <CardTitle className="tabular text-2xl">{formatCredits(data.available)}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4 text-sm">
            <Meter
              label="Used this period"
              used={Math.max(0, data.granted - data.available)}
              limit={data.granted || null}
              format={formatCredits}
            />
            {data.reserved > 0 && (
              <p className="text-muted-foreground">
                {formatCredits(data.reserved)} credits are held by work in progress. They are only
                charged if it succeeds.
              </p>
            )}
            {data.level !== 'ok' && (
              <StatusBadge status={data.level === 'empty' ? 'OUT_OF_CREDITS' : 'LOW_CREDITS'} />
            )}
            {action}
          </CardContent>
        </Card>
        <Card className="gap-4 lg:col-span-2">
          <CardHeader>
            <CardTitle className="text-base">Credit grants</CardTitle>
            <CardDescription>
              Spent in this order: included credits first, then packs.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {data.grants.length === 0 ? (
              <p className="text-sm text-muted-foreground">No credits available.</p>
            ) : (
              <ul className="divide-y">
                {data.grants.map((g) => (
                  <li
                    key={g.id}
                    className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5 text-sm"
                  >
                    <span className="font-medium">{SOURCE_LABEL[g.source]}</span>
                    <span className="tabular text-muted-foreground">
                      {formatCredits(g.remaining)} of {formatCredits(g.granted)} left · expires{' '}
                      {formatDate(g.expiresAt)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>
      <h3 className="pt-2 text-sm font-semibold">Credit history</h3>
      {history.isError && rows.length === 0 ? (
        <ErrorPanel
          title="Credit history could not be loaded"
          onRetry={() => void history.refetch()}
        />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Coins}
          title="No credits used yet"
          description="Verification, AI drafts, research and re-analysis use credits. Reply classification, unsubscribes and bounces are always free."
        />
      ) : (
        <DataTable
          caption="Credit history"
          columns={historyColumns}
          rows={rows}
          footer={
            history.hasNextPage ? (
              <Button
                variant="outline"
                size="sm"
                className="min-h-11 sm:min-h-9"
                disabled={history.isFetchingNextPage}
                onClick={() => void history.fetchNextPage()}
              >
                {history.isFetchingNextPage && (
                  <Loader2 className="size-4 animate-spin" aria-hidden />
                )}
                Load more
              </Button>
            ) : null
          }
        />
      )}
      {history.isError && rows.length > 0 && (
        <p role="alert" className="text-sm text-destructive">
          More history could not be loaded. Try again.
        </p>
      )}
    </section>
  );
}
