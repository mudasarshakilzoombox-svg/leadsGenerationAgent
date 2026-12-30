'use client';

import {
  type DataCredentialSource,
  type DataSourceInfo,
  DEPARTMENTS,
  DISCOVERY_MAX_COMPANIES,
  DISCOVERY_MAX_CONTACTS_PER_COMPANY,
  type DiscoveryRun,
  type DiscoveryRunPage,
  DiscoveryRunPageSchema,
  DiscoveryRunSchema,
  type DiscoveryRunStatus,
  EMPLOYEE_RANGES,
  INDUSTRIES,
  type IcpOverview,
  type Integrations,
  type SearchPlan,
  SENIORITIES,
  SENIORITY_LABELS,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Input } from '@lga/ui/components/input';
import { cn } from '@lga/ui/lib/utils';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, CircleSlash, Plug, Sparkles, Target } from 'lucide-react';
import { toast } from 'sonner';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useMemo, useRef, useState } from 'react';
import { DetailList, PageHeader, StatusBadge } from '@/components/data';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { JobProgress } from '@/components/job-progress';
import { ChipInput, MultiSelect, type Option } from '@/components/multi-select';
import {
  ConfirmDialog,
  EmptyState,
  ErrorPanel,
  LimitReachedPanel,
  PermissionPanel,
} from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError } from '@/lib/api/errors';
import { formatDateTime, formatRelative, humanize } from '@/lib/format';
import { Can, useCan, useWorkspace } from '@/lib/workspace-context';
import { formatCredits, useCreditBalance } from './billing-credits';
import { useDataSource, useInvalidateDataSource } from './data-source';
import { countryName, countryOptions } from './icps';

/**
 * Prospect discovery (PRD DISC-02, DISC-03, ADR-0047): plan a search from an active ICP, review
 * and edit the filters, see the provider's estimate, confirm large runs, then follow the run's
 * live counters, cancel it, and open the leads it found. Discovery uses the customer's own data
 * provider key when connected (0 credits), otherwise our own key at 1 credit per new contact found
 * (ADR-0055).
 */

const ACTIVE = new Set<DiscoveryRunStatus>(['QUEUED', 'RUNNING']);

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

const industryOptions: Option[] = INDUSTRIES.map((i) => ({ value: i, label: i }));
const sizeOptions: Option[] = EMPLOYEE_RANGES.map((r) => ({ value: r, label: `${r} employees` }));
const seniorityOptions: Option[] = SENIORITIES.map((s) => ({
  value: s,
  label: SENIORITY_LABELS[s],
}));
const departmentOptions: Option[] = DEPARTMENTS.map((d) => ({ value: d, label: d }));

const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 1 });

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
      <ErrorPanel title="Discovery runs could not be loaded" onRetry={() => void query.refetch()} />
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
                {formatRelative(run.startedAt ?? run.createdAt)}
              </time>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ------------------------------------------------------------------ plan and estimate

interface ActiveIcp {
  id: string;
  name: string;
  profileName: string;
  segments: { id: string; name: string }[];
}

export function DiscoverView({
  overview,
  integrations,
  dataSource: initialSource,
}: {
  overview: IcpOverview;
  integrations: Integrations;
  dataSource: DataSourceInfo;
}) {
  const { href } = useWorkspace();
  const canDiscover = useCan('prospects.discover');
  const { data: dataSource = initialSource } = useDataSource(initialSource);
  // The default data key (ADR-0056); only providers discovery can use (the catalog), not legacy or
  // unknown connections.
  const usable = integrations.providers.filter(
    (p) => p.category === 'DATA' && integrations.catalog.some((c) => c.key === p.provider),
  );
  const connection = usable.find((p) => p.isDefault) ?? usable[0];
  // Without a key of its own the workspace uses ours (ADR-0055); a broken key of its own is
  // reported, never replaced by ours.
  const broken = dataSource.source === 'BYOK' && dataSource.status === 'ERROR';
  const icps: ActiveIcp[] = useMemo(
    () =>
      overview.profiles.flatMap((p) =>
        p.icps
          .filter((i) => i.status === 'ACTIVE')
          .map((i) => ({ id: i.id, name: i.name, profileName: p.name, segments: i.segments })),
      ),
    [overview],
  );

  const header = (
    <PageHeader
      title="Run discovery"
      description="Search your data provider with an active ICP. You review the filters and the estimate before anything runs."
    />
  );
  if (!canDiscover) {
    return (
      <div className="space-y-6">
        {header}
        <PermissionPanel what="discovery" />
      </div>
    );
  }
  if (dataSource.source === 'NONE' || broken) {
    return (
      <div className="space-y-6">
        {header}
        <EmptyState
          icon={Plug}
          title={
            broken ? 'Your data provider key needs attention' : 'Connect a data provider first'
          }
          description={
            broken
              ? (connection?.lastErrorMessage ??
                'The provider rejected the key. Fix or remove it on the Channels page.')
              : 'Discovery needs a data provider key (for example Hunter or Apollo). Connect yours on the Channels page, or import a CSV instead.'
          }
          action={
            <Can
              permission="integrations.manage"
              fallback={
                <p className="text-sm text-muted-foreground">
                  Ask an Owner or Admin to connect one on the Channels page.
                </p>
              }
            >
              <Button asChild className="min-h-11 sm:min-h-9">
                <Link href={href('integrations')}>Go to Channels</Link>
              </Button>
            </Can>
          }
        />
      </div>
    );
  }
  if (icps.length === 0) {
    return (
      <div className="space-y-6">
        {header}
        <EmptyState
          icon={Target}
          title="Activate an ICP first"
          description="Discovery searches from an active ideal customer profile and its personas."
          action={
            <Button asChild className="min-h-11 sm:min-h-9">
              <Link href={href('icp')}>Open project docs</Link>
            </Button>
          }
        />
      </div>
    );
  }
  return (
    <div className="space-y-6">
      {header}
      <DiscoverFlow
        icps={icps}
        provider={dataSource.providerName}
        source={dataSource.source === 'PLATFORM' ? 'PLATFORM' : 'BYOK'}
      />
    </div>
  );
}

function DiscoverFlow({
  icps,
  provider,
  source: currentSource,
}: {
  icps: ActiveIcp[];
  provider: string;
  source: DataCredentialSource;
}) {
  const { membership, href } = useWorkspace();
  const router = useRouter();
  const qc = useQueryClient();
  const invalidateSource = useInvalidateDataSource();
  const wsId = membership.workspace.id;
  const [icpId, setIcpId] = useState(icps[0]!.id);
  const icp = icps.find((i) => i.id === icpId) ?? icps[0]!;
  const [personaIds, setPersonaIds] = useState<string[]>(icp.segments.map((s) => s.id));
  const [run, setRun] = useState<DiscoveryRun | null>(null);
  const [plan, setPlan] = useState<SearchPlan | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [limit, setLimit] = useState<{ used: number; limit: number } | null>(null);
  const startKey = useRef<{ runId: string; key: string } | null>(null);

  const chooseIcp = (id: string) => {
    setIcpId(id);
    setPersonaIds((icps.find((i) => i.id === id) ?? icp).segments.map((s) => s.id));
    setRun(null);
    setPlan(null);
  };
  const adopt = (next: DiscoveryRun) => {
    setRun(next);
    setPlan(next.plan);
    setConfirmed(false);
    setLimit(null);
  };

  const create = useMutation({
    mutationFn: () =>
      api(`/workspaces/${wsId}/discovery-runs`, DiscoveryRunSchema, {
        method: 'POST',
        body: {
          icpId,
          ...(personaIds.length && personaIds.length < icp.segments.length ? { personaIds } : {}),
        },
        headers: { 'Idempotency-Key': idempotencyKey() },
      }),
    onSuccess: adopt,
    onError: (error) => applyApiError(error),
  });
  const update = useMutation({
    mutationFn: (next: SearchPlan) =>
      api(`/workspaces/${wsId}/discovery-runs/${run!.id}`, DiscoveryRunSchema, {
        method: 'PATCH',
        body: { plan: next },
      }),
    onSuccess: adopt,
    onError: (error) => applyApiError(error),
  });
  const start = useMutation({
    mutationFn: () => {
      if (startKey.current?.runId !== run!.id) {
        startKey.current = { runId: run!.id, key: idempotencyKey() };
      }
      return api(`/workspaces/${wsId}/discovery-runs/${run!.id}/start`, DiscoveryRunSchema, {
        method: 'POST',
        body: { confirmed },
        headers: { 'Idempotency-Key': startKey.current.key },
      });
    },
    onSuccess: (started) => {
      void qc.invalidateQueries({ queryKey: ['ws', wsId, 'discovery-runs'] });
      router.push(href(`find-leads/runs/${started.id}`));
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'QUOTA_EXCEEDED') {
        const l = error.extensions.limit as { used?: number; limit?: number } | undefined;
        setLimit({ used: l?.used ?? 0, limit: l?.limit ?? 0 });
        return;
      }
      if (error instanceof ApiError && error.code === 'CREDITS_INSUFFICIENT') {
        void qc.invalidateQueries({ queryKey: ['ws', wsId, 'credits'] });
        toast.error(error.message, {
          action: { label: 'View credits', onClick: () => router.push(href('billing')) },
        });
        return;
      }
      if (error instanceof ApiError && error.extensions.reason === 'CREDENTIAL_SOURCE_CHANGED') {
        // A key was added or removed since the estimate: estimate again with the new source.
        void invalidateSource();
        toast.error(error.message);
        if (run) update.mutate(run.plan);
        return;
      }
      applyApiError(error);
    },
  });

  const dirty = Boolean(run && plan && JSON.stringify(plan) !== JSON.stringify(run.plan));
  const estimate = run?.estimate ?? null;
  // The estimate records the source it was made for; before one exists, the current source.
  const credits = (estimate?.credentialSource ?? currentSource) === 'PLATFORM';
  const needsConfirm = Boolean(estimate?.requiresConfirmation);
  const canRun = run?.status === 'AWAITING_CONFIRMATION' && !dirty && (!needsConfirm || confirmed);

  const onBuild = (e: FormEvent) => {
    e.preventDefault();
    create.mutate();
  };
  const onEstimate = (e: FormEvent) => {
    e.preventDefault();
    if (plan) update.mutate(plan);
  };
  const onStart = (e: FormEvent) => {
    e.preventDefault();
    if (canRun) start.mutate();
  };

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,24rem)] xl:items-start">
      <div className="min-w-0 space-y-6">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">1. Who to search for</CardTitle>
            <CardDescription>Pick an active ICP and the personas to find.</CardDescription>
          </CardHeader>
          <CardContent>
            <form method="post" onSubmit={onBuild} className="space-y-5">
              <fieldset className="space-y-2">
                <legend className="mb-2 text-sm font-medium">ICP</legend>
                {icps.map((i) => (
                  <label
                    key={i.id}
                    className={cn(
                      'flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm',
                      i.id === icpId && 'border-brand bg-brand-soft/40',
                    )}
                  >
                    <input
                      type="radio"
                      name="icp"
                      value={i.id}
                      checked={i.id === icpId}
                      onChange={() => chooseIcp(i.id)}
                      className="mt-0.5 size-5 shrink-0 accent-[var(--brand)] sm:size-4"
                    />
                    <span className="min-w-0">
                      <span className="block font-medium">{i.name}</span>
                      <span className="block text-muted-foreground">
                        {i.profileName} · {i.segments.length}{' '}
                        {i.segments.length === 1 ? 'persona' : 'personas'}
                      </span>
                    </span>
                  </label>
                ))}
              </fieldset>
              {icp.segments.length > 0 && (
                <fieldset className="space-y-1">
                  <legend className="mb-2 text-sm font-medium">Personas</legend>
                  {icp.segments.map((s) => (
                    <label key={s.id} className="flex min-h-11 items-center gap-3 text-sm">
                      <input
                        type="checkbox"
                        checked={personaIds.includes(s.id)}
                        onChange={(e) => {
                          setPersonaIds((ids) =>
                            e.target.checked ? [...ids, s.id] : ids.filter((x) => x !== s.id),
                          );
                          setRun(null);
                          setPlan(null);
                        }}
                        className="size-5 shrink-0 accent-[var(--brand)] sm:size-4"
                      />
                      {s.name}
                    </label>
                  ))}
                </fieldset>
              )}
              <SubmitButton
                pending={create.isPending}
                pendingLabel="Building plan…"
                disabled={icp.segments.length > 0 && personaIds.length === 0}
                variant={run ? 'outline' : 'default'}
                className="min-h-11 sm:min-h-9"
              >
                {run ? 'Rebuild search plan' : 'Build search plan'}
              </SubmitButton>
            </form>
          </CardContent>
        </Card>

        {run && plan && (
          <PlanEditor
            plan={plan}
            onChange={setPlan}
            onSubmit={onEstimate}
            pending={update.isPending}
            dirty={dirty}
            retry={Boolean(run.estimateError)}
            ignored={estimate?.ignored ?? []}
            provider={provider}
          />
        )}
      </div>

      <div className="min-w-0 space-y-6 xl:sticky xl:top-6">
        {!run ? (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Estimate</CardTitle>
              <CardDescription>
                Build the search plan to see how many companies and people {provider} can find.
                Nothing runs until you press Run discovery.
                {credits && ' Each new contact found uses 1 credit; nothing found costs nothing.'}
              </CardDescription>
            </CardHeader>
          </Card>
        ) : (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">3. Estimate</CardTitle>
              <CardDescription>
                {credits
                  ? `From ${provider}'s free company search, using our ${provider} account. Each new contact found uses 1 credit; duplicates and nothing found cost nothing.`
                  : estimate?.providerUnit === 'CREDIT'
                    ? `From ${provider}'s company search. ${provider} charges your own plan for each email it reveals, not our credits.`
                    : `From ${provider}'s free company search. Searches are billed by ${provider} on your own key, not in credits.`}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form method="post" onSubmit={onStart} className="space-y-5">
                {run.estimateError ? (
                  <ErrorPanel
                    title="We couldn't estimate this search"
                    message={run.estimateError.message}
                  />
                ) : estimate ? (
                  <DetailList
                    items={[
                      { label: 'Companies matching', value: fmt(estimate.companiesMatching) },
                      { label: 'Companies to search', value: fmt(estimate.companiesToSearch) },
                      { label: 'Contacts (up to)', value: fmt(estimate.contacts) },
                      credits
                        ? {
                            label: 'Discovery credits (up to)',
                            value: `${fmt(estimate.discoveryCredits)} credits`,
                          }
                        : {
                            label: `${provider} ${estimate.providerUnit === 'CREDIT' ? 'credits' : 'searches'} (up to)`,
                            value:
                              estimate.providerSearchesRemaining === null
                                ? fmt(estimate.providerSearches)
                                : `${fmt(estimate.providerSearches)} of ${fmt(estimate.providerSearchesRemaining)} left`,
                          },
                      {
                        label: 'Verification later',
                        value: `${fmt(estimate.verificationCredits)} credits`,
                      },
                    ]}
                  />
                ) : null}
                {estimate && credits && <CreditsAvailable needed={estimate.discoveryCredits} />}
                {dirty && (
                  <p className="text-sm text-muted-foreground">
                    You changed the plan. Update the estimate before running.
                  </p>
                )}
                {estimate && needsConfirm && !dirty && (
                  <label className="flex min-h-11 items-start gap-3 rounded-lg border border-warning/40 bg-warning/5 p-3 text-sm">
                    <input
                      type="checkbox"
                      checked={confirmed}
                      onChange={(e) => setConfirmed(e.target.checked)}
                      className="mt-0.5 size-5 shrink-0 accent-[var(--brand)] sm:size-4"
                    />
                    <span>
                      {credits
                        ? `I understand this search may add up to ${fmt(estimate.contacts)} contacts and use up to ${fmt(estimate.discoveryCredits)} credits, 1 per new contact found.`
                        : `I understand this search may add up to ${fmt(estimate.contacts)} contacts and use up to ${fmt(estimate.providerSearches)} ${estimate.providerUnit === 'CREDIT' ? 'credits' : 'searches'} from my ${provider} plan.`}
                    </span>
                  </label>
                )}
                {limit && (
                  <LimitReachedPanel
                    label="Stored contacts"
                    used={limit.used}
                    limit={limit.limit}
                    isOwner={membership.roleKey === 'OWNER'}
                    upgradeHref={`/${membership.workspace.slug}/billing#plans`}
                  />
                )}
                <SubmitButton
                  pending={start.isPending}
                  pendingLabel="Starting…"
                  disabled={!canRun}
                  className="min-h-11 w-full sm:min-h-9"
                >
                  <Sparkles aria-hidden />
                  Run discovery
                </SubmitButton>
              </form>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}

function PlanEditor({
  plan,
  onChange,
  onSubmit,
  pending,
  dirty,
  retry,
  ignored,
  provider,
}: {
  plan: SearchPlan;
  onChange: (next: SearchPlan) => void;
  onSubmit: (e: FormEvent) => void;
  pending: boolean;
  dirty: boolean;
  retry: boolean;
  ignored: string[];
  provider: string;
}) {
  const company = (patch: Partial<SearchPlan['company']>) =>
    onChange({ ...plan, company: { ...plan.company, ...patch } });
  const people = (patch: Partial<SearchPlan['people']>) =>
    onChange({ ...plan, people: { ...plan.people, ...patch } });
  const clamp = (value: string, max: number) =>
    Math.max(1, Math.min(max, Math.round(Number(value) || 1)));

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">2. Search plan</CardTitle>
        <CardDescription>
          Built from the ICP. Edit any filter, then update the estimate.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form method="post" onSubmit={onSubmit} className="space-y-6">
          <fieldset className="grid gap-5 md:grid-cols-2">
            <legend className="mb-3 text-sm font-semibold">Companies</legend>
            <Field label="Industries">
              {(p) => (
                <MultiSelect
                  id={p.id}
                  label="Industries"
                  options={industryOptions}
                  value={plan.company.industries}
                  onChange={(v) =>
                    company({ industries: v as SearchPlan['company']['industries'] })
                  }
                  max={20}
                  placeholder="Search industries…"
                  describedBy={p['aria-describedby']}
                />
              )}
            </Field>
            <Field label="Headquarters countries">
              {(p) => (
                <MultiSelect
                  id={p.id}
                  label="Headquarters countries"
                  options={countryOptions()}
                  value={plan.company.countries}
                  onChange={(v) => company({ countries: v as SearchPlan['company']['countries'] })}
                  max={60}
                  placeholder="Search countries…"
                  describedBy={p['aria-describedby']}
                />
              )}
            </Field>
            <Field label="Company size">
              {(p) => (
                <MultiSelect
                  id={p.id}
                  label="Company size"
                  options={sizeOptions}
                  value={plan.company.employeeRanges}
                  onChange={(v) =>
                    company({ employeeRanges: v as SearchPlan['company']['employeeRanges'] })
                  }
                  max={8}
                  placeholder="Search sizes…"
                  describedBy={p['aria-describedby']}
                />
              )}
            </Field>
            <Field label="Keywords" hint="Finds companies described by any of these words.">
              {(p) => (
                <ChipInput
                  id={p.id}
                  label="Keywords"
                  value={plan.company.keywords}
                  onChange={(v) => company({ keywords: v })}
                  max={20}
                  maxLength={60}
                  describedBy={p['aria-describedby']}
                />
              )}
            </Field>
            <Field label="Excluded domains" hint="Never searched (e.g. customers, competitors).">
              {(p) => (
                <ChipInput
                  id={p.id}
                  label="Excluded domains"
                  value={plan.company.excludeDomains}
                  onChange={(v) => company({ excludeDomains: v.map((d) => d.toLowerCase()) })}
                  max={200}
                  maxLength={253}
                  placeholder="example.com"
                  describedBy={p['aria-describedby']}
                />
              )}
            </Field>
            <Field
              label="Excluded countries"
              hint={
                plan.company.excludeCountries.length
                  ? plan.company.excludeCountries.map(countryName).join(', ')
                  : undefined
              }
            >
              {(p) => (
                <MultiSelect
                  id={p.id}
                  label="Excluded countries"
                  options={countryOptions()}
                  value={plan.company.excludeCountries}
                  onChange={(v) =>
                    company({ excludeCountries: v as SearchPlan['company']['excludeCountries'] })
                  }
                  max={60}
                  placeholder="Search countries…"
                  describedBy={p['aria-describedby']}
                />
              )}
            </Field>
          </fieldset>

          <fieldset className="grid gap-5 md:grid-cols-2">
            <legend className="mb-3 text-sm font-semibold">People</legend>
            <Field label="Seniority">
              {(p) => (
                <MultiSelect
                  id={p.id}
                  label="Seniority"
                  options={seniorityOptions}
                  value={plan.people.seniorities}
                  onChange={(v) =>
                    people({ seniorities: v as SearchPlan['people']['seniorities'] })
                  }
                  max={8}
                  placeholder="Search levels…"
                  describedBy={p['aria-describedby']}
                />
              )}
            </Field>
            <Field label="Departments">
              {(p) => (
                <MultiSelect
                  id={p.id}
                  label="Departments"
                  options={departmentOptions}
                  value={plan.people.departments}
                  onChange={(v) =>
                    people({ departments: v as SearchPlan['people']['departments'] })
                  }
                  max={8}
                  placeholder="Search departments…"
                  describedBy={p['aria-describedby']}
                />
              )}
            </Field>
            <Field label="Companies to search" hint={`1 to ${DISCOVERY_MAX_COMPANIES}.`}>
              {(p) => (
                <Input
                  {...p}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={DISCOVERY_MAX_COMPANIES}
                  value={plan.maxCompanies}
                  onChange={(e) =>
                    onChange({
                      ...plan,
                      maxCompanies: clamp(e.target.value, DISCOVERY_MAX_COMPANIES),
                    })
                  }
                  className="min-h-11 sm:min-h-9"
                />
              )}
            </Field>
            <Field label="People per company" hint={`1 to ${DISCOVERY_MAX_CONTACTS_PER_COMPANY}.`}>
              {(p) => (
                <Input
                  {...p}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={DISCOVERY_MAX_CONTACTS_PER_COMPANY}
                  value={plan.contactsPerCompany}
                  onChange={(e) =>
                    onChange({
                      ...plan,
                      contactsPerCompany: clamp(e.target.value, DISCOVERY_MAX_CONTACTS_PER_COMPANY),
                    })
                  }
                  className="min-h-11 sm:min-h-9"
                />
              )}
            </Field>
          </fieldset>

          {ignored.length > 0 && (
            <div className="rounded-lg border bg-muted/40 p-3 text-sm">
              <p className="font-medium">Not used by {provider}</p>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">
                {ignored.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            </div>
          )}

          <SubmitButton
            pending={pending}
            pendingLabel="Estimating…"
            disabled={!dirty && !retry}
            variant="outline"
            className="min-h-11 sm:min-h-9"
          >
            Update estimate
          </SubmitButton>
        </form>
      </CardContent>
    </Card>
  );
}

// ------------------------------------------------------------------ run progress and outcome

export function DiscoveryRunView({ initial }: { initial: DiscoveryRun }) {
  const { membership, href } = useWorkspace();
  const qc = useQueryClient();
  const wsId = membership.workspace.id;
  const query = useQuery({
    queryKey: ['ws', wsId, 'discovery-run', initial.id],
    queryFn: () => api(`/workspaces/${wsId}/discovery-runs/${initial.id}`, DiscoveryRunSchema),
    initialData: initial,
    refetchInterval: (q) => discoveryPoll(q.state.data),
  });
  const run = query.data;
  const [confirmCancel, setConfirmCancel] = useState(false);
  const cancel = useMutation({
    mutationFn: () =>
      api(`/workspaces/${wsId}/discovery-runs/${run.id}/cancel`, DiscoveryRunSchema, {
        method: 'POST',
      }),
    onSuccess: (next) => {
      qc.setQueryData(['ws', wsId, 'discovery-run', run.id], next);
      void qc.invalidateQueries({ queryKey: ['ws', wsId, 'discovery-runs'] });
      setConfirmCancel(false);
    },
    onError: (error) => {
      setConfirmCancel(false);
      applyApiError(error);
    },
  });
  const active = ACTIVE.has(run.status);
  const leadsHref = href(`find-leads?run=${run.id}`);
  const p = run.progress;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Discovery run"
        description={run.icp.name}
        actions={
          <>
            <StatusBadge status={run.status} label={STATUS_LABEL[run.status]} />
            {active && !run.cancelRequested && (
              <Can permission="prospects.discover">
                <Button
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  onClick={() => setConfirmCancel(true)}
                >
                  <CircleSlash aria-hidden />
                  Cancel run
                </Button>
              </Can>
            )}
          </>
        }
      />

      {active && (
        <JobProgress
          title="Discovering leads"
          description={
            run.cancelRequested
              ? 'Stopping after the current company. Results found so far are kept.'
              : 'Searching companies and the people at each one.'
          }
          steps={[
            { key: 'companies', label: 'Finding matching companies' },
            {
              key: 'people',
              label: 'Searching people at each company',
              detail: `${fmt(p.companiesProcessed)} of ${fmt(p.companiesTotal)} companies`,
            },
            { key: 'done', label: 'Leads ready to review' },
          ]}
          currentStep={p.companiesTotal === 0 ? 'companies' : 'people'}
          percent={p.percent}
        />
      )}

      {run.status === 'COMPLETED' && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <CheckCircle2 className="size-5 text-success" aria-hidden />
              Discovery finished
            </CardTitle>
            <CardDescription>
              {fmt(p.new)} new {p.new === 1 ? 'lead' : 'leads'} from {fmt(p.companiesProcessed)}{' '}
              companies. New contacts are unverified until verification runs.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {(run.errorCode === 'CONTACT_LIMIT' || run.errorCode === 'NO_CREDITS') &&
              run.errorMessage && (
                <p className="rounded-lg border border-warning/40 bg-warning/5 p-3 text-sm">
                  {run.errorMessage}
                </p>
              )}
            <OutcomeActions leadsHref={leadsHref} billing={run.errorCode === 'NO_CREDITS'} />
          </CardContent>
        </Card>
      )}

      {run.status === 'CANCELED' && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Discovery cancelled</CardTitle>
            <CardDescription>
              {p.new > 0
                ? `${fmt(p.new)} new ${p.new === 1 ? 'lead was' : 'leads were'} kept from before you cancelled.`
                : 'Nothing was added before you cancelled.'}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <OutcomeActions leadsHref={p.new > 0 ? leadsHref : null} />
          </CardContent>
        </Card>
      )}

      {run.status === 'FAILED' && (
        <div className="space-y-3">
          <ErrorPanel
            title="Discovery stopped"
            message={`${run.errorMessage ?? 'The search could not finish.'}${p.new > 0 ? ` ${fmt(p.new)} new leads found before it stopped are kept.` : ''}`}
          />
          <OutcomeActions
            leadsHref={p.new > 0 ? leadsHref : null}
            channels={run.errorCode !== 'STUCK'}
          />
        </div>
      )}

      <section aria-labelledby="run-counters" className="space-y-3">
        <h2 id="run-counters" className="text-base font-semibold">
          Results
        </h2>
        <RunCounters run={run} />
      </section>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Search plan</CardTitle>
        </CardHeader>
        <CardContent>
          <DetailList
            items={[
              {
                label: run.startedAt ? 'Started' : 'Created',
                // Time-zone dependent: the browser's value replaces the server's.
                value: (
                  <time dateTime={run.startedAt ?? run.createdAt} suppressHydrationWarning>
                    {formatDateTime(run.startedAt ?? run.createdAt)}
                  </time>
                ),
              },
              { label: 'Industries', value: run.plan.company.industries.join(', ') || 'Any' },
              {
                label: 'Countries',
                value: run.plan.company.countries.map(countryName).join(', ') || 'Any',
              },
              { label: 'Company size', value: run.plan.company.employeeRanges.join(', ') || 'Any' },
              { label: 'Keywords', value: run.plan.company.keywords.join(', ') || 'None' },
              {
                label: 'Seniority',
                value:
                  run.plan.people.seniorities.map((s) => SENIORITY_LABELS[s]).join(', ') || 'Any',
              },
              { label: 'Departments', value: run.plan.people.departments.join(', ') || 'Any' },
              {
                label: 'Size',
                value: `${fmt(run.plan.maxCompanies)} companies, up to ${fmt(run.plan.contactsPerCompany)} people each`,
              },
            ]}
          />
        </CardContent>
      </Card>

      <ConfirmDialog
        open={confirmCancel}
        onOpenChange={setConfirmCancel}
        title="Cancel this discovery run?"
        consequence="It stops after the current company. Contacts and leads found so far are kept."
        confirmLabel="Cancel run"
        onConfirm={() => cancel.mutate()}
        pending={cancel.isPending}
      />
    </div>
  );
}

function OutcomeActions({
  leadsHref,
  channels = false,
  billing = false,
}: {
  leadsHref: string | null;
  channels?: boolean;
  billing?: boolean;
}) {
  const { href } = useWorkspace();
  return (
    <div className="flex flex-col gap-2 sm:flex-row">
      {leadsHref && (
        <Button asChild className="min-h-11 sm:min-h-9">
          <Link href={leadsHref}>View leads</Link>
        </Button>
      )}
      <RunDiscoveryLink variant="outline" label="Run another search" />
      {channels && (
        <Button asChild variant="ghost" className="min-h-11 sm:min-h-9">
          <Link href={href('integrations')}>Check your data provider</Link>
        </Button>
      )}
      {billing && (
        <Button asChild variant="ghost" className="min-h-11 sm:min-h-9">
          <Link href={href('billing')}>View credits</Link>
        </Button>
      )}
    </div>
  );
}

/** On our key: the credits the workspace has against what the search may use (ADR-0055). */
function CreditsAvailable({ needed }: { needed: number }) {
  const { href } = useWorkspace();
  const { data, isPending, isError } = useCreditBalance();
  if (isPending || isError) return null;
  const short = data.available < needed;
  return (
    <p
      className={cn(
        'rounded-lg border p-3 text-sm',
        short ? 'border-warning/40 bg-warning/5' : 'text-muted-foreground',
      )}
    >
      You have {formatCredits(data.available)} credits.
      {data.available < 1 ? (
        <>
          {' '}
          Add credits to run this search.{' '}
          <Link href={href('billing')} className="font-medium underline underline-offset-4">
            View credits
          </Link>
        </>
      ) : short ? (
        ' The search stops when they run out; leads found by then are kept.'
      ) : null}
    </p>
  );
}
