'use client';

// Quick start and lead refill (PRD CAM-13, CAM-14, ADR-0064). Quick start takes an active ICP to
// a Draft campaign: it estimates a lead search, then the API creates the campaign and a lead run
// that finds, checks, enrolls and writes step-1 drafts. The drafts wait for review. Lead refill
// keeps a running campaign supplied within a monthly credit cap.
import {
  type CampaignLeadRun,
  CampaignLeadRunStateSchema,
  type DiscoveryRun,
  DiscoveryRunSchema,
  LEAD_RUN_FAILURE_LABELS,
  LEAD_RUN_STAGE_LABELS,
  type LeadRunTier,
  MailboxListSchema,
  OPEN_LEAD_RUN_STATUSES,
  QUICK_START_DEFAULT_TIERS,
  QUICK_START_SIZES,
  QuickStartResultSchema,
  quickStartCredits,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Checkbox } from '@lga/ui/components/checkbox';
import { cn } from '@lga/ui/lib/utils';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, CircleAlert, Loader2, Sparkles, Users } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';
import { PageHeader } from '@/components/data';
import { FormMessage, SubmitButton } from '@/components/forms';
import { EmptyState, ErrorPanel, TableSkeleton } from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { BasicsFields, NewCampaignView, useActiveIcps } from './campaign-wizard';
import { TierPicker } from './lead-refill';

const OPEN = new Set<string>(OPEN_LEAD_RUN_STATUSES);
const plural = (n: number, word: string) =>
  `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

// ------------------------------------------------------------------ new campaign

const MODES = [
  { key: 'quick', label: 'Quick start' },
  { key: 'step', label: 'Step by step' },
] as const;

/** `/campaigns/new`: Quick start (default) or the step-by-step wizard (`?mode=step`). */
export function NewCampaignTabs() {
  const { href } = useWorkspace();
  const router = useRouter();
  const params = useSearchParams();
  const mode = params.get('mode') === 'step' ? 'step' : 'quick';
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <PageHeader
        title="New campaign"
        description={
          mode === 'quick'
            ? 'Pick an ICP and we prepare the campaign: leads found, checked, scored and drafted for your review.'
            : 'Pick who to target. Leads, senders, schedule and the sequence come next.'
        }
        back={{ href: href('campaigns'), label: 'Campaigns' }}
      />
      <div role="tablist" aria-label="How to create" className="inline-flex rounded-lg border p-1">
        {MODES.map((m) => (
          <button
            key={m.key}
            type="button"
            role="tab"
            id={`mode-${m.key}`}
            aria-selected={mode === m.key}
            aria-controls={`panel-${m.key}`}
            onClick={() =>
              router.replace(href(m.key === 'step' ? 'campaigns/new?mode=step' : 'campaigns/new'))
            }
            className={cn(
              'min-h-11 rounded-md px-4 text-sm font-medium transition-colors sm:min-h-9',
              'focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:outline-none',
              mode === m.key
                ? 'bg-brand-soft text-foreground'
                : 'text-muted-foreground hover:bg-accent',
            )}
          >
            {m.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`panel-${mode}`} aria-labelledby={`mode-${mode}`}>
        {mode === 'quick' ? <QuickStartForm /> : <NewCampaignView embedded />}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Quick start form

/** CAM-13: ICP → estimate → create and prepare. */
export function QuickStartForm() {
  const { base, href, project, user, membership } = useWorkspace();
  const router = useRouter();
  const qc = useQueryClient();
  const canDiscover = useCan('prospects.discover');
  const canGenerate = useCan('drafts.generate');
  const { icps } = useActiveIcps();
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<{ id: string; profileId: string } | null>(null);
  const [offeringId, setOfferingId] = useState<string | null>(null);
  const [size, setSize] = useState<number>(QUICK_START_SIZES[0]);
  const [tiers, setTiers] = useState<LeadRunTier[]>([...QUICK_START_DEFAULT_TIERS]);
  const [run, setRun] = useState<DiscoveryRun | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [key, setKey] = useState(idempotencyKey);
  const fallback = icps.find((i) => i.profileId === project?.id) ?? icps[0];
  const icp = picked ?? (fallback ? { id: fallback.id, profileId: fallback.profileId } : null);
  const icpName = icps.find((i) => i.id === icp?.id)?.name ?? '';

  const mailboxes = useQuery({
    queryKey: ['ws', membership.workspace.id, 'mailboxes'],
    queryFn: () => api(`${base}/mailboxes`, MailboxListSchema),
  });
  const senders = (mailboxes.data?.items ?? []).filter(
    (m) => m.owner?.id === user.id && m.status === 'CONNECTED',
  );

  const reset = () => {
    setRun(null);
    setConfirmed(false);
    setKey(idempotencyKey());
  };

  const estimate = useMutation({
    mutationFn: async () => {
      const planned = await api(`${base}/discovery-runs`, DiscoveryRunSchema, {
        method: 'POST',
        body: { icpId: icp!.id },
        headers: { 'Idempotency-Key': idempotencyKey() },
      });
      if (planned.plan.maxCompanies === size) return planned;
      return api(`${base}/discovery-runs/${planned.id}`, DiscoveryRunSchema, {
        method: 'PATCH',
        body: { plan: { ...planned.plan, maxCompanies: size } },
      });
    },
    onSuccess: (next) => {
      setRun(next);
      setConfirmed(false);
      if (next.estimateError) toast.error(next.estimateError.message);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const create = useMutation({
    mutationFn: () =>
      api(`${base}/campaigns/quick-start`, QuickStartResultSchema, {
        method: 'POST',
        body: {
          name: name.trim() || icpName || 'New campaign',
          businessProfileId: icp!.profileId,
          icpId: icp!.id,
          ...(offeringId ? { offeringId } : {}),
          discoveryRunId: run!.id,
          tiers,
          confirmed,
        },
        headers: { 'idempotency-key': key },
      }),
    onSuccess: (result) => {
      void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id, 'campaigns'] });
      toast.success('Campaign created. We are finding and preparing your leads.');
      router.push(href(`campaigns/${result.campaignId}`));
    },
    onError: (e) => {
      const campaignId = e instanceof ApiError ? e.extensions.campaignId : undefined;
      if (e instanceof ApiError && e.extensions.reason === 'CONFIRMATION_REQUIRED') {
        toast.error(e.message);
        setKey(idempotencyKey());
        return;
      }
      if (typeof campaignId === 'string') {
        // The Draft exists but its lead search could not start: open it.
        toast.error(errorMessage(e));
        router.push(href(`campaigns/${campaignId}`));
        return;
      }
      toast.error(errorMessage(e), {
        ...(e instanceof ApiError && e.code === 'CREDITS_INSUFFICIENT'
          ? { action: { label: 'View credits', onClick: () => router.push(href('billing')) } }
          : {}),
      });
      reset();
    },
  });

  if (!canDiscover || !canGenerate) {
    return (
      <Card>
        <CardContent className="space-y-3 pt-6">
          <FormMessage>
            Quick start finds leads and writes drafts. Your role can&apos;t do both: use Step by
            step, or ask an Owner or Admin.
          </FormMessage>
        </CardContent>
      </Card>
    );
  }

  const est = run?.estimate ?? null;
  const credits = est
    ? quickStartCredits(est.contacts, {
        credentialSource: est.credentialSource,
        autonomyLevel: 'L1',
      })
    : null;
  const needsConfirm = Boolean(est?.requiresConfirmation);
  const canCreate =
    run?.status === 'AWAITING_CONFIRMATION' && Boolean(est) && (!needsConfirm || confirmed);

  const onEstimate = (e: FormEvent) => {
    e.preventDefault();
    if (icp) estimate.mutate();
  };
  const onCreate = (e: FormEvent) => {
    e.preventDefault();
    if (canCreate) create.mutate();
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Who to reach</CardTitle>
          <CardDescription>
            We find leads for this ICP, check their emails, score them and write the first email for
            each. You review the drafts before anything is sent.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form method="post" noValidate onSubmit={onEstimate} className="space-y-6">
            <BasicsFields
              name={name}
              onName={setName}
              icpId={icp?.id ?? ''}
              onIcp={(next) => {
                if (next.profileId !== icp?.profileId) setOfferingId(null);
                setPicked(next);
                reset();
              }}
              offeringId={offeringId}
              onOffering={setOfferingId}
              basicsEditable
              disabled={estimate.isPending || create.isPending}
            />
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">How many companies to search</legend>
              <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Companies">
                {QUICK_START_SIZES.map((n) => (
                  <label
                    key={n}
                    className={cn(
                      'flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm sm:min-h-9',
                      size === n && 'border-brand bg-brand-soft/40',
                    )}
                  >
                    <input
                      type="radio"
                      name="size"
                      value={n}
                      checked={size === n}
                      onChange={() => {
                        setSize(n);
                        reset();
                      }}
                      className="size-4 accent-[var(--brand)]"
                    />
                    {n} companies
                  </label>
                ))}
              </div>
            </fieldset>
            <TierPicker
              legend="Leads to add"
              value={tiers}
              onChange={setTiers}
              disabled={create.isPending}
            />
            <div className="flex justify-end">
              <SubmitButton
                variant={run ? 'outline' : 'default'}
                pending={estimate.isPending}
                pendingLabel="Estimating…"
                disabled={!icp}
              >
                {run ? 'Estimate again' : 'See estimate'}
              </SubmitButton>
            </div>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Senders</CardTitle>
          <CardDescription>
            Your connected mailboxes are added. You can change them later.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {mailboxes.isPending ? (
            <TableSkeleton rows={1} columns={2} />
          ) : mailboxes.isError ? (
            <ErrorPanel onRetry={() => void mailboxes.refetch()} />
          ) : senders.length === 0 ? (
            <EmptyState
              icon={Users}
              title="No connected mailbox of yours"
              description="The campaign is prepared without senders. Connect a mailbox before you launch."
              action={
                <Button asChild variant="outline">
                  <Link href={href('integrations')}>Open Channels</Link>
                </Button>
              }
            />
          ) : (
            <ul className="flex flex-wrap gap-2">
              {senders.map((m) => (
                <li key={m.id}>
                  <Badge variant="secondary" className="max-w-full truncate">
                    {m.emailAddress}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {est && credits && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Estimate</CardTitle>
            <CardDescription>
              Up to {plural(est.contacts, 'contact')} from{' '}
              {plural(est.companiesToSearch, 'company')}. Credits are only used for what is actually
              found and written.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form method="post" noValidate onSubmit={onCreate} className="space-y-4">
              <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-4">
                <div>
                  <dt className="text-muted-foreground">Finding leads</dt>
                  <dd className="font-medium tabular-nums">
                    {est.credentialSource === 'BYOK' ? 'Your key, 0' : `≤ ${credits.discovery}`}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Checking emails</dt>
                  <dd className="font-medium tabular-nums">≤ {credits.verification}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">First emails</dt>
                  <dd className="font-medium tabular-nums">≤ {credits.drafts}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Total credits</dt>
                  <dd className="font-semibold tabular-nums">≤ {credits.total}</dd>
                </div>
              </dl>
              {needsConfirm && (
                <label htmlFor="qs-confirm" className="flex min-h-11 items-start gap-3 text-sm">
                  <Checkbox
                    id="qs-confirm"
                    checked={confirmed}
                    onChange={(e) => setConfirmed(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>
                    This search may add up to {plural(est.contacts, 'contact')}. I confirm the run.
                  </span>
                </label>
              )}
              <div className="flex justify-end">
                <SubmitButton
                  pending={create.isPending}
                  pendingLabel="Creating…"
                  disabled={!canCreate}
                  className="w-full sm:w-auto"
                >
                  <Sparkles aria-hidden />
                  Create and prepare
                </SubmitButton>
              </div>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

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
  if (query.isError) return <ErrorPanel onRetry={() => void query.refetch()} />;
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
  return (
    <Card aria-live="polite">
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
