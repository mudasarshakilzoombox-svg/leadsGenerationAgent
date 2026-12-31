'use client';

// Launch preparation (PRD CAM-04, APR-03, APR-04; ADR-0017, ADR-0058): draft generation with a
// cost confirmation and progress, the launch checklist with fix links, and Launch or Submit for
// approval by permission. Used by the wizard's Review step.
import {
  type CampaignSetup,
  type DraftSummary,
  DraftSummarySchema,
  GenerateDraftsResultSchema,
  LAUNCH_CHECK_LABELS,
  type LaunchCheck,
  LaunchCheckSchema,
  type LaunchChecks,
  LaunchChecksSchema,
  LaunchResultSchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Progress } from '@lga/ui/components/misc';
import { cn } from '@lga/ui/lib/utils';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  CircleAlert,
  Clock,
  CreditCard,
  Loader2,
  MessageSquareWarning,
  RefreshCw,
  Rocket,
  Send,
  Sparkles,
} from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { LimitReachedPanel } from '@/components/limits';
import { ConfirmDialog, ErrorPanel } from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatDateTime } from '@/lib/format';
import { useCan, useWorkspace } from '@/lib/workspace-context';

/** What the launch panel needs from the wizard's autosave. */
export interface LaunchHost {
  setup: CampaignSetup;
  flush: () => Promise<void>;
  version: { current: number };
  replace: (next: CampaignSetup) => void;
  markStale: () => void;
}

type WizardFix = 'leads' | 'senders' | 'sequence';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const credits = (n: number) => `${n % 1 === 0 ? n : n.toFixed(1)} credit${n === 1 ? '' : 's'}`;

export const draftSummaryKey = (campaignId: string) => ['campaign-drafts', campaignId, 'summary'];
export const launchChecksKey = (campaignId: string) => ['campaign-launch-checks', campaignId];

/** The draft summary, polled while drafts are being written. */
export function useDraftSummary(campaignId: string) {
  const { base } = useWorkspace();
  return useQuery({
    queryKey: draftSummaryKey(campaignId),
    queryFn: () => api(`${base}/campaigns/${campaignId}/drafts/summary`, DraftSummarySchema),
    refetchInterval: (q) => ((q.state.data?.byStatus.PENDING_GENERATION ?? 0) > 0 ? 3000 : false),
  });
}

/** Fix target → a route, or a wizard step when the panel sits inside the wizard (APR-03 AC2). */
function useFixTarget(campaignId: string, onSelect?: (step: WizardFix) => void) {
  const { href } = useWorkspace();
  return (fix: LaunchCheck['fix']): { href?: string; step?: WizardFix } | null => {
    switch (fix) {
      case 'workspace-settings':
        return { href: href('settings') };
      case 'billing':
        return { href: href('billing') };
      case 'channels':
        return { href: href('integrations') };
      case 'campaigns':
        return { href: href('campaigns') };
      case 'campaign-review':
        return { href: href(`campaigns/${campaignId}/review`) };
      case 'campaign-leads':
      case 'campaign-senders':
      case 'campaign-sequence': {
        const step = fix.slice('campaign-'.length) as WizardFix;
        return onSelect ? { step } : { href: href(`campaigns/${campaignId}/edit?step=${step}`) };
      }
      default:
        return null;
    }
  };
}

/** The approval request banner: pending, or the rejection comment on a Draft (APR-04 AC3). */
export function ApprovalBanner({ setup }: { setup: CampaignSetup }) {
  const a = setup.approval;
  if (setup.status === 'PENDING_APPROVAL' && a?.status === 'PENDING') {
    return (
      <div
        role="status"
        className="flex items-start gap-3 rounded-lg border border-warning/40 bg-warning/5 p-3 text-sm"
      >
        <Clock className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
        <div className="space-y-1">
          <p className="font-medium">Waiting for approval</p>
          <p className="text-muted-foreground">
            {a.requestedBy?.name ? `${a.requestedBy.name} asked` : 'Approval was requested'} on{' '}
            {formatDateTime(a.createdAt)}. An Owner or Admin approves or rejects the launch.
            Changing leads, senders or the sequence cancels the request.
          </p>
        </div>
      </div>
    );
  }
  if (setup.status === 'DRAFT' && a?.status === 'REJECTED') {
    return (
      <div
        role="status"
        className="flex items-start gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm"
      >
        <MessageSquareWarning className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
        <div className="min-w-0 space-y-1">
          <p className="font-medium">
            Launch rejected{a.decidedBy?.name ? ` by ${a.decidedBy.name}` : ''}
            {a.decidedAt ? ` on ${formatDateTime(a.decidedAt)}` : ''}
          </p>
          {a.comment && (
            <blockquote className="border-l-2 pl-3 break-words whitespace-pre-wrap text-muted-foreground">
              {a.comment}
            </blockquote>
          )}
          <p className="text-muted-foreground">Make the changes, then submit it again.</p>
        </div>
      </div>
    );
  }
  return null;
}

/** "Paused: out of credits" (CAM-04 AC4): drafting resumes by itself once credits are back. */
export function OutOfCreditsBanner({ since }: { since: string }) {
  const { href } = useWorkspace();
  return (
    <div
      role="alert"
      className="flex flex-col gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm sm:flex-row sm:items-center sm:justify-between"
    >
      <p className="flex items-start gap-2">
        <CreditCard className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
        <span>
          <span className="font-medium">Paused: out of credits.</span> Drafting stopped on{' '}
          {formatDateTime(since)}. It resumes by itself when credits are available.
        </span>
      </p>
      <Button asChild className="h-11 shrink-0 sm:h-9">
        <Link href={href('billing')}>Buy credits</Link>
      </Button>
    </div>
  );
}

/** Drafts: counts, Generate drafts with its cost, progress and the review link (CAM-04). */
export function DraftsPanel({
  setup,
  summary,
  onGenerated,
}: {
  setup: CampaignSetup;
  summary: DraftSummary;
  onGenerated: () => void;
}) {
  const { base, href } = useWorkspace();
  const canGenerate = useCan('drafts.generate');
  const [confirming, setConfirming] = useState(false);
  const isTemplate = setup.autonomyLevel === 'L0';
  const cost = summary.toGenerate * summary.creditsPerDraft;
  const short = !isTemplate && cost > summary.creditsAvailable;
  const review = summary.byStatus.NEEDS_REVIEW ?? 0;
  const failed = summary.byStatus.GENERATION_FAILED ?? 0;
  const step1 = summary.steps.find((s) => s.stepOrder === 1);
  const step1Written = step1
    ? (step1.byStatus.NEEDS_REVIEW ?? 0) +
      (step1.byStatus.APPROVED ?? 0) +
      (step1.byStatus.GENERATION_FAILED ?? 0)
    : 0;
  const step1Pending = step1?.byStatus.PENDING_GENERATION ?? 0;
  const generating = step1Pending > 0 && !setup.generationPaused;

  const generate = useMutation({
    mutationFn: () =>
      api(`${base}/campaigns/${setup.id}/drafts/generate`, GenerateDraftsResultSchema, {
        method: 'POST',
        body: {},
        headers: { 'idempotency-key': idempotencyKey() },
      }),
    onSuccess: (r) => {
      setConfirming(false);
      toast.success(
        r.queued > 0
          ? `Writing ${plural(r.queued, 'draft')}. You can leave this page.`
          : 'Every lead already has a draft.',
      );
      onGenerated();
    },
    onError: (e) => {
      setConfirming(false);
      toast.error(errorMessage(e));
    },
  });

  const consequence = isTemplate
    ? `Fills your step 1 template for ${plural(summary.toGenerate, 'lead')}. Templates use no credits.`
    : `Writes ${plural(summary.toGenerate, 'first email')} for ${credits(cost)} at most (${credits(summary.creditsPerDraft)} each, ${credits(summary.creditsAvailable)} available). Drafts that can't be written or still need fixing are free.`;

  return (
    <section aria-labelledby="drafts-heading" className="space-y-3 rounded-lg border p-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <h3 id="drafts-heading" className="text-sm font-semibold">
            First emails
          </h3>
          <p className="text-sm text-muted-foreground">
            {summary.step1Approved} of {summary.firstDayVolume} needed for the first day approved
            {review > 0 && ` · ${review} to review`}
            {failed > 0 && ` · ${failed} couldn't be written`}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {summary.total > 0 && (
            <Button asChild variant="outline" className="h-11 sm:h-9">
              <Link href={href(`campaigns/${setup.id}/review`)}>
                Review drafts{review > 0 ? ` (${review})` : ''}
              </Link>
            </Button>
          )}
          {canGenerate && summary.toGenerate > 0 && (
            <Button
              className="h-11 sm:h-9"
              disabled={
                generate.isPending || short || (summary.creditsAvailable <= 0 && !isTemplate)
              }
              onClick={() => setConfirming(true)}
            >
              {generate.isPending ? (
                <Loader2 className="animate-spin" aria-hidden />
              ) : (
                <Sparkles aria-hidden />
              )}
              {isTemplate ? 'Fill templates' : 'Generate drafts'}
              <span className="text-xs opacity-80">
                ({isTemplate ? `${summary.toGenerate}` : credits(cost)})
              </span>
            </Button>
          )}
        </div>
      </div>
      {short && canGenerate && summary.toGenerate > 0 && (
        <p className="flex items-start gap-2 text-sm text-destructive-text">
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            Writing {plural(summary.toGenerate, 'draft')} needs {credits(cost)}; you have{' '}
            {credits(summary.creditsAvailable)}.{' '}
            <Link href={href('billing')} className="underline underline-offset-4">
              Buy credits
            </Link>
          </span>
        </p>
      )}
      {generating && (
        <div className="space-y-1" role="status" aria-live="polite">
          <Progress
            value={Math.round((step1Written / Math.max(1, step1Written + step1Pending)) * 100)}
            aria-label="Writing drafts"
          />
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-3 animate-spin" aria-hidden />
            Writing drafts: {step1Written} of {step1Written + step1Pending} done
          </p>
        </div>
      )}
      {summary.total > 0 &&
        summary.step1Approved >= summary.firstDayVolume &&
        summary.firstDayVolume > 0 && (
          <p className="flex items-center gap-2 text-sm">
            <CheckCircle2 className="size-4 text-success" aria-hidden /> All first-day emails are
            approved.
          </p>
        )}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={isTemplate ? 'Fill the templates?' : 'Generate drafts?'}
        consequence={consequence}
        confirmLabel={isTemplate ? 'Fill templates' : `Generate for ${credits(cost)}`}
        destructive={false}
        pending={generate.isPending}
        onConfirm={() => generate.mutate()}
      />
    </section>
  );
}

/** The launch checklist (APR-03 AC1/AC2): every check with its status and a fix link. */
export function LaunchChecklist({
  checks,
  campaignId,
  onSelect,
}: {
  checks: LaunchCheck[];
  campaignId: string;
  onSelect?: (step: WizardFix) => void;
}) {
  const target = useFixTarget(campaignId, onSelect);
  return (
    <ul className="divide-y rounded-lg border" aria-label="Launch checks">
      {checks.map((c) => {
        const fix = c.status === 'PASS' ? null : target(c.fix);
        const Icon =
          c.status === 'PASS' ? CheckCircle2 : c.status === 'WARN' ? AlertTriangle : CircleAlert;
        return (
          <li key={c.id} className="space-y-3 p-3">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-start gap-2">
                <Icon
                  className={cn(
                    'mt-0.5 size-4 shrink-0',
                    c.status === 'PASS' && 'text-success',
                    c.status === 'WARN' && 'text-warning',
                    c.status === 'FAIL' && 'text-destructive',
                  )}
                  aria-hidden
                />
                <div className="min-w-0">
                  <p className="text-sm font-medium">
                    {LAUNCH_CHECK_LABELS[c.id]}
                    <span className="sr-only">
                      :{' '}
                      {c.status === 'PASS' ? 'passed' : c.status === 'WARN' ? 'warning' : 'failed'}
                    </span>
                  </p>
                  {c.detail && !c.limit && (
                    <p className="text-sm break-words text-muted-foreground">{c.detail}</p>
                  )}
                </div>
              </div>
              {fix &&
                !c.limit &&
                (fix.step ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-11 shrink-0 sm:h-8"
                    onClick={() => onSelect?.(fix.step!)}
                  >
                    Fix
                  </Button>
                ) : (
                  <Button asChild variant="outline" size="sm" className="h-11 shrink-0 sm:h-8">
                    <Link href={fix.href!}>Fix</Link>
                  </Button>
                ))}
            </div>
            {c.limit && <LimitReachedPanel limit={c.limit} />}
          </li>
        );
      })}
    </ul>
  );
}

const ChecksErrorSchema = z.object({ checks: z.array(LaunchCheckSchema) });

/** The checks a 422 LAUNCH_CHECKS_FAILED carried, if any. */
export function failedChecks(error: unknown): LaunchCheck[] | null {
  if (!(error instanceof ApiError)) return null;
  const parsed = ChecksErrorSchema.safeParse(error.extensions);
  return parsed.success ? parsed.data.checks : null;
}

/**
 * The Review step's launch section: approval banner, out-of-credits banner, drafts, checklist,
 * and Launch (Owner/Admin, or a Member when approval is off) or Submit for approval (APR-04).
 */
export function LaunchPanel({
  host,
  onSelect,
}: {
  host: LaunchHost;
  onSelect?: (step: WizardFix) => void;
}) {
  const { base, href } = useWorkspace();
  const qc = useQueryClient();
  const { setup } = host;
  const canLaunch = useCan('campaigns.launch');
  const canSubmit = useCan('campaigns.submit_for_approval');
  const [confirming, setConfirming] = useState(false);
  const [refused, setRefused] = useState<LaunchCheck[] | null>(null);
  const summary = useDraftSummary(setup.id);
  const isDraft = setup.status === 'DRAFT';
  const approvedKey = summary.data?.step1Approved ?? -1;
  const checks = useQuery({
    queryKey: [...launchChecksKey(setup.id), setup.rowVersion, approvedKey],
    queryFn: () => api(`${base}/campaigns/${setup.id}/launch-checks`, LaunchChecksSchema),
    enabled: isDraft,
  });

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: draftSummaryKey(setup.id) });
    void qc.invalidateQueries({ queryKey: launchChecksKey(setup.id) });
  };

  const mode: 'launch' | 'submit' | null = canLaunch ? 'launch' : canSubmit ? 'submit' : null;
  const act = useMutation({
    mutationFn: async () => {
      await host.flush();
      return api(
        `${base}/campaigns/${setup.id}/${mode === 'launch' ? 'launch' : 'submit-for-approval'}`,
        LaunchResultSchema,
        {
          method: 'POST',
          headers: {
            'if-match': `W/"${host.version.current}"`,
            'idempotency-key': idempotencyKey(),
          },
        },
      );
    },
    onSuccess: (r) => {
      setConfirming(false);
      setRefused(null);
      host.replace(r.campaign);
      if (mode === 'submit') {
        toast.success(
          r.approvers?.length
            ? `Sent for approval to ${r.approvers.join(', ')}.`
            : 'Sent for approval.',
        );
      } else {
        toast.success(
          r.campaign.status === 'SCHEDULED'
            ? `Campaign scheduled for ${formatDateTime(r.campaign.startAt)}.`
            : 'Campaign launched.',
        );
      }
      refresh();
    },
    onError: (e) => {
      setConfirming(false);
      const failed = failedChecks(e);
      if (failed) setRefused(failed);
      else if (e instanceof ApiError && e.code === 'PRECONDITION_FAILED') host.markStale();
      toast.error(errorMessage(e));
    },
  });

  const shown: LaunchChecks | undefined = refused
    ? { ready: false, checks: refused, checkedAt: new Date().toISOString() }
    : checks.data;
  const ready = shown?.ready === true;

  return (
    <section aria-labelledby="launch-heading" className="space-y-4">
      <h3 id="launch-heading" className="sr-only">
        Launch
      </h3>
      <ApprovalBanner setup={setup} />
      {setup.generationPaused && <OutOfCreditsBanner since={setup.generationPaused.since} />}
      {summary.isPending ? (
        <div className="h-20 animate-pulse rounded-lg bg-muted" aria-label="Loading drafts" />
      ) : summary.isError ? (
        <ErrorPanel onRetry={() => void summary.refetch()} />
      ) : (
        <DraftsPanel setup={setup} summary={summary.data} onGenerated={refresh} />
      )}
      {isDraft && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-semibold">Launch checks</p>
            <Button
              variant="ghost"
              size="sm"
              className="h-11 sm:h-8"
              onClick={() => {
                setRefused(null);
                void checks.refetch();
              }}
              disabled={checks.isFetching}
            >
              <RefreshCw className={cn(checks.isFetching && 'animate-spin')} aria-hidden />
              Check again
            </Button>
          </div>
          {checks.isPending && !refused ? (
            <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-4 animate-spin" aria-hidden /> Running launch checks…
            </p>
          ) : checks.isError && !refused ? (
            <ErrorPanel onRetry={() => void checks.refetch()} />
          ) : shown ? (
            <LaunchChecklist checks={shown.checks} campaignId={setup.id} onSelect={onSelect} />
          ) : null}
        </div>
      )}
      {(setup.status === 'ACTIVE' || setup.status === 'SCHEDULED') && (
        <p className="flex items-center gap-2 text-sm">
          <Rocket className="size-4 text-success" aria-hidden />
          {setup.status === 'SCHEDULED'
            ? `Scheduled to start ${formatDateTime(setup.startAt)}.`
            : `Launched ${formatDateTime(setup.launchedAt)}.`}{' '}
          <Link href={href(`campaigns/${setup.id}`)} className="underline underline-offset-4">
            View campaign
          </Link>
        </p>
      )}
      {isDraft && mode && (
        <div className="flex flex-col items-stretch gap-2 sm:items-end">
          <Button
            className="h-11 sm:h-9"
            disabled={!ready || act.isPending}
            onClick={() => setConfirming(true)}
          >
            {act.isPending ? (
              <Loader2 className="animate-spin" aria-hidden />
            ) : mode === 'launch' ? (
              <Rocket aria-hidden />
            ) : (
              <Send aria-hidden />
            )}
            {mode === 'launch' ? 'Launch' : 'Submit for approval'}
          </Button>
          {!ready && shown && (
            <p className="text-xs text-muted-foreground sm:text-right">
              Fix the failed checks to {mode === 'launch' ? 'launch' : 'submit'}.
            </p>
          )}
        </div>
      )}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={mode === 'launch' ? 'Launch this campaign?' : 'Submit for approval?'}
        consequence={
          mode === 'launch'
            ? `It becomes Active${setup.startAt ? `, or Scheduled until ${formatDateTime(setup.startAt)}` : ''}, and its approved emails go out in the send window. Changing leads, senders or the sequence later sends it back to Draft.`
            : 'Owners and Admins are emailed to approve the launch. Changing leads, senders or the sequence cancels the request.'
        }
        confirmLabel={mode === 'launch' ? 'Launch' : 'Submit'}
        destructive={false}
        pending={act.isPending}
        onConfirm={() => act.mutate()}
      />
    </section>
  );
}
