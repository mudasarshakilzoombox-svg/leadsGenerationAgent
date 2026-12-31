'use client';

import {
  type CampaignLeadRun,
  CampaignLeadRunStateSchema,
  LEAD_RUN_FAILURE_LABELS,
  LEAD_RUN_STAGE_LABELS,
  OPEN_LEAD_RUN_STATUSES,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { cn } from '@lga/ui/lib/utils';
import { useQuery } from '@tanstack/react-query';
import { Check, CircleAlert, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { FormMessage } from '@/components/forms';
import { ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';

const plural = (n: number, word: string) =>
  `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

const OPEN = new Set<string>(OPEN_LEAD_RUN_STATUSES);

// ------------------------------------------------------------------ lead run progress

const STAGES = OPEN_LEAD_RUN_STATUSES;

function stageState(run: CampaignLeadRun, stage: (typeof STAGES)[number]) {
  const at = STAGES.indexOf(run.status as (typeof STAGES)[number]);
  const i = STAGES.indexOf(stage);
  if (run.status === 'DONE') return 'done';
  if (at < 0) return i === 0 ? 'failed' : 'idle';
  return i < at ? 'done' : i === at ? 'active' : 'idle';
}

export function useLeadRun(campaignId: string) {
  const { base, membership } = useWorkspace();
  return useQuery({
    queryKey: ['ws', membership.workspace.id, 'campaign', campaignId, 'lead-run'],
    queryFn: () => api(`${base}/campaigns/${campaignId}/lead-run`, CampaignLeadRunStateSchema),
    refetchInterval: (q) =>
      q.state.data?.run && OPEN.has(q.state.data.run.status) ? 5_000 : false,
  });
}

/**
 * "Preparing your campaign" (CAM-13 AC3): the open lead run's stages, polled every 5 s, then
 * "Review N drafts" or what went wrong. Hidden when the campaign never had a lead run.
 */
export function LeadRunCard({ campaignId, editHref }: { campaignId: string; editHref: string }) {
  const { href } = useWorkspace();
  const query = useLeadRun(campaignId);
  if (query.isError) return <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />;
  const run = query.data?.run;
  if (query.isPending || !run) return null;
  const open = OPEN.has(run.status);
  // A finished refill is shown on the refill card; only a running one or a Quick start here.
  if (!open && run.kind === 'REFILL') return null;
  const refill = run.kind === 'REFILL';
  const title = open
    ? refill
      ? 'Finding new leads'
      : 'Preparing your campaign'
    : run.status === 'DONE'
      ? 'Your campaign is prepared'
      : "Preparing didn't finish";
  const active = STAGES.find((s) => stageState(run, s) === 'active');
  return (
    <Card>
      {/* Each new stage once; the counts below change with every poll. */}
      <p className="sr-only" role="status">
        {title}
        {active ? `: ${LEAD_RUN_STAGE_LABELS[active]}` : ''}
      </p>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          {open ? (
            <Loader2 className="size-4 animate-spin text-brand" aria-hidden />
          ) : run.status === 'DONE' ? (
            <Check className="size-4 text-success" aria-hidden />
          ) : (
            <CircleAlert className="size-4 text-destructive" aria-hidden />
          )}
          {title}
        </CardTitle>
        <CardDescription>
          {open
            ? 'You can leave this page. We email you when the drafts are ready for review.'
            : `Found ${plural(run.found, 'new lead')}, added ${plural(run.enrolled, 'lead')}.`}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <ol className="grid gap-2 sm:grid-cols-4">
          {STAGES.map((stage) => {
            const state = stageState(run, stage);
            return (
              <li
                key={stage}
                className={cn(
                  'flex items-center gap-2 rounded-md border px-3 py-2 text-sm',
                  state === 'active' && 'border-brand bg-brand-soft/40 font-medium',
                  state === 'done' && 'text-muted-foreground',
                )}
              >
                {state === 'done' ? (
                  <Check className="size-4 shrink-0 text-success" aria-hidden />
                ) : state === 'active' ? (
                  <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden />
                ) : (
                  <span className="size-4 shrink-0 rounded-full border" aria-hidden />
                )}
                <span>
                  {LEAD_RUN_STAGE_LABELS[stage]}
                  {stage === 'FINDING' &&
                  state === 'active' &&
                  run.discovery.progress.companiesTotal > 0
                    ? ` ${run.discovery.progress.companiesProcessed}/${run.discovery.progress.companiesTotal}`
                    : ''}
                </span>
                <span className="sr-only">
                  {state === 'done' ? '(done)' : state === 'active' ? '(in progress)' : ''}
                </span>
              </li>
            );
          })}
        </ol>
        {run.status === 'DONE' && run.draftsQueued > 0 && (
          <Button asChild>
            <Link href={href(`campaigns/${campaignId}/review`)}>
              Review {plural(run.draftsQueued, 'draft')}
            </Link>
          </Button>
        )}
        {run.status === 'DONE' && run.draftsQueued === 0 && (
          <FormMessage>
            No lead matched the tiers you picked. Add leads from the editor.{' '}
            <Link className="underline" href={editHref}>
              Add leads
            </Link>
          </FormMessage>
        )}
        {run.status === 'FAILED' && (
          <div className="space-y-3">
            <FormMessage tone="error">
              {run.failureCode ? LEAD_RUN_FAILURE_LABELS[run.failureCode] : 'Something went wrong.'}
            </FormMessage>
            <div className="flex flex-wrap gap-2">
              <Button asChild variant="outline">
                <Link href={editHref}>Add leads</Link>
              </Button>
              {run.failureCode === 'NO_CREDITS' && (
                <Button asChild variant="outline">
                  <Link href={href('billing')}>View credits</Link>
                </Button>
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
