'use client';

import { RelativeTime } from '@/components/local-time';
import {
  type DiscoveryRun,
  type DiscoveryRunPage,
  DiscoveryRunPageSchema,
  type DiscoveryRunStatus,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { useQuery } from '@tanstack/react-query';
import { Sparkles } from 'lucide-react';
import Link from 'next/link';
import { StatusBadge } from '@/components/data';
import { ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';

import { Can, useWorkspace } from '@/lib/workspace-context';

const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 1 });

/**
 * Prospect discovery (PRD DISC-02, DISC-03, ADR-0047): plan a search from an active ICP, review
 * and edit the filters, see the provider's estimate, confirm large runs, then follow the run's
 * live counters, cancel it, and open the leads it found. Discovery uses the customer's own data
 * provider key when connected (0 credits), otherwise our own key at 1 credit per new contact found
 * (ADR-0055).
 */

export const ACTIVE = new Set<DiscoveryRunStatus>(['QUEUED', 'RUNNING']);

export const STATUS_LABEL: Record<DiscoveryRunStatus, string> = {
  PLANNED: 'Planned',
  AWAITING_CONFIRMATION: 'Ready to run',
  QUEUED: 'Queued',
  RUNNING: 'Running',
  COMPLETED: 'Completed',
  FAILED: 'Failed',
  CANCELED: 'Cancelled',
};

/** ADR-0028: every 3 s while active, every 10 s after 2 minutes, then stop. */
export const discoveryPoll = (run: DiscoveryRun | undefined, now = Date.now()) =>
  run && ACTIVE.has(run.status)
    ? now - new Date(run.startedAt ?? run.createdAt).getTime() > 120_000
      ? 10_000
      : 3_000
    : false;

// ------------------------------------------------------------------ shared pieces

/** "Run discovery" for members who may discover (Owner, Admin, Member). */
export function RunDiscoveryLink({
  variant = 'default',
  label = 'Run discovery',
}: {
  variant?: 'default' | 'outline';
  label?: string;
}) {
  const { href } = useWorkspace();
  return (
    <Can permission="prospects.discover">
      <Button asChild variant={variant} className="min-h-11 sm:min-h-9">
        <Link href={href('find-leads/discover')}>
          <Sparkles aria-hidden />
          {label}
        </Link>
      </Button>
    </Can>
  );
}

/** DISC-03 AC1: found, new, duplicates, skipped (suppressed or excluded). */
export function RunCounters({ run }: { run: DiscoveryRun }) {
  const p = run.progress;
  const skipped = p.suppressed + p.excluded;
  const tiles = [
    { label: 'Found', value: p.found, hint: 'People the provider returned' },
    { label: 'New', value: p.new, hint: 'Added as contacts and leads' },
    { label: 'Duplicates', value: p.duplicates, hint: 'Already in this workspace' },
    {
      label: 'Skipped',
      value: skipped,
      hint: `${fmt(p.suppressed)} suppressed · ${fmt(p.excluded)} excluded`,
    },
  ];
  return (
    <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {tiles.map((t) => (
        <div key={t.label} className="rounded-lg border bg-card p-4">
          <dt className="text-sm text-muted-foreground">{t.label}</dt>
          <dd className="tabular mt-1 text-2xl font-semibold">{fmt(t.value)}</dd>
          <dd className="mt-1 text-xs text-muted-foreground">{t.hint}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Recent runs on Find Leads (cards on every width; each opens the run). */
export function DiscoveryRunsSection({ initial }: { initial: DiscoveryRunPage | null }) {
  const { membership, href } = useWorkspace();
  const query = useQuery({
    queryKey: ['ws', membership.workspace.id, 'discovery-runs'],
    queryFn: () =>
      api(`/workspaces/${membership.workspace.id}/discovery-runs?limit=5`, DiscoveryRunPageSchema),
    ...(initial ? { initialData: initial } : {}),
    refetchInterval: (q) => (q.state.data?.data.some((r) => ACTIVE.has(r.status)) ? 5_000 : false),
  });
  if (query.isError) {
    return (
      <ErrorPanel
        title="Discovery runs could not be loaded"
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const runs = query.data?.data ?? [];
  if (runs.length === 0) return null;
  return (
    <section aria-labelledby="discovery-runs" className="space-y-3">
      <h2 id="discovery-runs" className="text-base font-semibold">
        Discovery runs
      </h2>
      <ul className="grid gap-3 md:grid-cols-2">
        {runs.map((run) => (
          <li key={run.id} className="min-w-0">
            <Link
              href={href(`find-leads/runs/${run.id}`)}
              className="flex min-h-11 flex-col gap-2 rounded-lg border bg-card p-4 transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              <span className="flex min-w-0 items-center justify-between gap-3">
                <span className="min-w-0 truncate font-medium">{run.icp.name}</span>
                <StatusBadge status={run.status} label={STATUS_LABEL[run.status]} />
              </span>
              <span className="tabular text-sm text-muted-foreground">
                {fmt(run.progress.new)} new · {fmt(run.progress.duplicates)} duplicates ·{' '}
                {fmt(run.progress.suppressed + run.progress.excluded)} skipped
              </span>
              {/* Relative to "now": the browser's value replaces the server's without a warning. */}
              <time
                dateTime={run.startedAt ?? run.createdAt}
                suppressHydrationWarning
                className="text-xs text-muted-foreground"
              >
                <RelativeTime iso={run.startedAt ?? run.createdAt} />
              </time>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
