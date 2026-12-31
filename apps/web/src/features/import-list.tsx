'use client';

import { RelativeTime } from '@/components/local-time';
import {
  type ImportBatch,
  type ImportPage,
  ImportPageSchema,
  type ImportStatus,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { useQuery } from '@tanstack/react-query';
import { FileUp } from 'lucide-react';
import Link from 'next/link';
import { StatusBadge } from '@/components/data';
import { ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';

import { Can, useWorkspace } from '@/lib/workspace-context';

const fmt = (n: number) => n.toLocaleString('en-US');

/**
 * CSV import (PRD DISC-04, ADR-0030, ADR-0048): upload (≤ 20 MB, ≤ 50,000 rows) → map columns
 * with a 20-row preview → lawful basis and source → background import with live counters →
 * summary and error report. Rows become contacts; leads too when an ICP is chosen.
 */

export const ACTIVE = new Set<ImportStatus>(['QUEUED', 'PROCESSING']);

export const IMPORT_STATUS_LABEL: Record<ImportStatus, string> = {
  UPLOADED: 'Uploaded',
  MAPPING: 'Mapping',
  QUEUED: 'Queued',
  PROCESSING: 'Importing',
  COMPLETED: 'Completed',
  FAILED: 'Failed',
  EXPIRED: 'Expired',
};

/** ADR-0028: every 3 s while active, every 10 s after 2 minutes, then stop. */
export const importPoll = (batch: ImportBatch | undefined, now = Date.now()) =>
  batch && ACTIVE.has(batch.status)
    ? now - new Date(batch.startedAt ?? batch.createdAt).getTime() > 120_000
      ? 10_000
      : 3_000
    : false;

// ------------------------------------------------------------------ shared pieces

export function ImportCsvLink({ variant = 'outline' }: { variant?: 'default' | 'outline' }) {
  const { href } = useWorkspace();
  return (
    <Can permission="prospects.import">
      <Button asChild variant={variant} className="min-h-11 sm:min-h-9">
        <Link href={href('find-leads/import')}>
          <FileUp aria-hidden />
          Import CSV
        </Link>
      </Button>
    </Can>
  );
}

/** Recent imports on Find Leads (cards; each opens the import). */
export function ImportsSection({ initial }: { initial: ImportPage | null }) {
  const { membership, href } = useWorkspace();
  const query = useQuery({
    queryKey: ['ws', membership.workspace.id, 'imports'],
    queryFn: () => api(`/workspaces/${membership.workspace.id}/imports?limit=5`, ImportPageSchema),
    ...(initial ? { initialData: initial } : {}),
    refetchInterval: (q) => (q.state.data?.data.some((i) => ACTIVE.has(i.status)) ? 5_000 : false),
  });
  if (query.isError) {
    return (
      <ErrorPanel
        title="Imports could not be loaded"
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const items = query.data?.data ?? [];
  if (items.length === 0) return null;
  return (
    <section aria-labelledby="recent-imports" className="space-y-3">
      <h2 id="recent-imports" className="text-base font-semibold">
        CSV imports
      </h2>
      <ul className="grid gap-3 md:grid-cols-2">
        {items.map((item) => (
          <li key={item.id} className="min-w-0">
            <Link
              href={href(`find-leads/imports/${item.id}`)}
              className="flex min-h-11 flex-col gap-2 rounded-lg border bg-card p-4 transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              <span className="flex min-w-0 items-center justify-between gap-3">
                <span className="min-w-0 truncate font-medium">{item.fileName}</span>
                <StatusBadge status={item.status} label={IMPORT_STATUS_LABEL[item.status]} />
              </span>
              <span className="tabular text-sm text-muted-foreground">
                {fmt(item.progress.imported)} imported · {fmt(item.progress.updated)} updated ·{' '}
                {fmt(item.progress.failed + item.progress.skipped + item.progress.suppressed)} not
                imported
              </span>
              <time
                dateTime={item.createdAt}
                suppressHydrationWarning
                className="text-xs text-muted-foreground"
              >
                <RelativeTime iso={item.createdAt} />
              </time>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
