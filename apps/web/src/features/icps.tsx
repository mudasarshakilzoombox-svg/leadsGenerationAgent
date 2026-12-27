'use client';

// PRD ICP-01 to ICP-03 (P1.3, ADR-0042): generate ICP proposals with hints, edit them with
// structured inputs, version (editing an active ICP creates the next version), activate, history
// and compare. Countries: the client chooses from all countries (owner decision 2026-11-30).
import { zodResolver } from '@hookform/resolvers/zod';
import {
  COUNTRY_CODES,
  DEPARTMENTS,
  EMPLOYEE_RANGES,
  ExclusionsSchema,
  FirmographicsSchema,
  type IcpCompare,
  IcpCompareSchema,
  type IcpDetail,
  IcpDetailSchema,
  type IcpGeneration,
  IcpGenerationSchema,
  IcpVersionsSchema,
  INDUSTRIES,
  type OfferingSummary,
  PersonaSchema,
  type ProfileIcps,
  ProfileIcpsSchema,
  SENIORITIES,
  SENIORITY_LABELS,
  type ScoringWeights,
  ScoringWeightsSchema,
  UpdateIcpRequestSchema,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { Input, Textarea } from '@lga/ui/components/input';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Archive,
  ArrowLeft,
  CheckCircle2,
  GitCompare,
  History,
  Plus,
  Sparkles,
  Target,
  Trash2,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { Controller, useFieldArray, useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { PageHeader, StatusBadge } from '@/components/data';
import { applyApiError, Field, FormMessage, SubmitButton } from '@/components/forms';
import { JobProgress } from '@/components/job-progress';
import { ChipInput, MultiSelect, type Option } from '@/components/multi-select';
import { EmptyState, ErrorPanel } from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatDate } from '@/lib/format';
import { useUnsavedGuard } from '@/lib/use-unsaved-guard';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { IcpScoringCard, ScoringWeightsField } from './scoring';

// ------------------------------------------------------------------ options

let countryCache: Option[] | null = null;
export function countryOptions(): Option[] {
  if (countryCache) return countryCache;
  const names = new Intl.DisplayNames(['en'], { type: 'region' });
  countryCache = COUNTRY_CODES.map((code) => ({ value: code, label: names.of(code) ?? code })).sort(
    (a, b) => a.label.localeCompare(b.label),
  );
  return countryCache;
}
const industryOptions: Option[] = INDUSTRIES.map((i) => ({ value: i, label: i }));
const departmentOptions: Option[] = DEPARTMENTS.map((d) => ({ value: d, label: d }));
export const countryName = (code: string) =>
  countryOptions().find((c) => c.value === code)?.label ?? code;

const ACTIVE_GEN = new Set(['QUEUED', 'RUNNING']);
export const generationPoll = (g: IcpGeneration | null | undefined, now = Date.now()) =>
  g && ACTIVE_GEN.has(g.status)
    ? now - new Date(g.createdAt).getTime() > 120_000
      ? 5_000
      : 3_000
    : false;

export const isGenerating = (g: IcpGeneration | null | undefined) =>
  Boolean(g && ACTIVE_GEN.has(g.status));

/** ICP-01: progress of a generation (Reading your profile → Proposing ICPs → Done). */
export function IcpGenerationProgress({ generation }: { generation: IcpGeneration }) {
  return (
    <JobProgress
      title={generation.trigger === 'AUTO' ? 'Proposing ICPs for your business' : 'Generating ICPs'}
      description="The agent reads your confirmed profile and proposes 1 to 3 ideal customer profiles."
      steps={[
        { key: 'reading', label: 'Reading your profile' },
        { key: 'proposing', label: 'Proposing ICPs' },
        { key: 'done', label: 'Done' },
      ]}
      currentStep={generation.status === 'QUEUED' ? 'reading' : 'proposing'}
      percent={generation.status === 'QUEUED' ? 15 : 60}
    />
  );
}

// ------------------------------------------------------------------ Project docs section

/** One business's ICPs on Project docs: generate (with hints), progress, lineage cards. */
export function ProfileIcpsSection({
  profileId,
  profileStatus,
}: {
  profileId: string;
  profileStatus: string;
}) {
  const { base, href, membership } = useWorkspace();
  const canEdit = useCan('icp.edit');
  const queryClient = useQueryClient();
  const key = ['ws', membership.workspace.id, 'profile-icps', profileId];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api(`${base}/business-profiles/${profileId}/icps`, ProfileIcpsSchema),
    refetchInterval: (q) => generationPoll(q.state.data?.latestGeneration),
  });
  const [hintsOpen, setHintsOpen] = useState(false);
  const data = query.data;
  const generation = data?.latestGeneration ?? null;
  const generating = Boolean(generation && ACTIVE_GEN.has(generation.status));
  const ready = profileStatus === 'READY';

  if (query.isError) return <ErrorPanel onRetry={() => void query.refetch()} />;
  if (!data) return <p className="text-sm text-muted-foreground">Loading ICPs…</p>;

  return (
    <div className="space-y-3">
      {generating && generation && <IcpGenerationProgress generation={generation} />}
      {generation?.status === 'FAILED' && (
        <ErrorPanel
          title="ICPs could not be generated"
          message={generation.errorMessage ?? 'Try again in a moment.'}
          {...(canEdit && ready ? { onRetry: () => setHintsOpen(true) } : {})}
        />
      )}
      {data.data.length === 0 && !generating ? (
        <EmptyState
          icon={Target}
          title="No ICPs yet"
          description={
            ready
              ? 'Generate ideal customer profiles from this business. You review every proposal before it is used.'
              : 'Confirm the business profile ("Looks right") first; ICPs are proposed from it.'
          }
          action={
            canEdit && ready ? (
              <Button className="min-h-11 sm:min-h-9" onClick={() => setHintsOpen(true)}>
                <Sparkles aria-hidden /> Generate ICPs
              </Button>
            ) : !ready ? (
              <Button variant="outline" className="min-h-11 sm:min-h-9" asChild>
                <Link href={href(`business-profiles/${profileId}`)}>Review the profile</Link>
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {data.data.map((l) => (
              <li key={l.lineageId}>
                <Card className="h-full gap-3 py-4">
                  <CardContent className="space-y-2 px-4">
                    <div className="flex items-start justify-between gap-2">
                      <Link
                        href={href(`icps/${l.latest.id}`)}
                        className="min-h-11 font-medium underline-offset-2 hover:underline sm:min-h-0"
                      >
                        {l.latest.name}
                      </Link>
                      <StatusBadge status={l.latest.status} />
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Version {l.latest.version}
                      {l.active && l.active.id !== l.latest.id
                        ? ` · v${l.active.version} is active`
                        : ''}{' '}
                      · {l.personas} persona{l.personas === 1 ? '' : 's'}
                    </p>
                    {(l.industries.length > 0 || l.countries.length > 0) && (
                      <p className="text-sm text-muted-foreground">
                        {[
                          ...l.industries.slice(0, 3),
                          ...l.countries.slice(0, 3).map(countryName),
                        ].join(' · ')}
                      </p>
                    )}
                  </CardContent>
                </Card>
              </li>
            ))}
          </ul>
          {canEdit && ready && !generating && (
            <Button
              variant="outline"
              className="min-h-11 sm:min-h-9"
              onClick={() => setHintsOpen(true)}
            >
              <Sparkles aria-hidden /> Generate more ICPs
            </Button>
          )}
        </>
      )}
      <GenerateIcpsDialog
        open={hintsOpen}
        onOpenChange={setHintsOpen}
        profileId={profileId}
        cost={data.nextGeneration}
        onStarted={() => void queryClient.invalidateQueries({ queryKey: key })}
      />
    </div>
  );
}

// ------------------------------------------------------------------ hints dialog (ICP-01 AC3)

const HintsFormSchema = z.object({
  bestCustomers: z.array(z.string()),
  dealSize: z.string().max(120),
  countries: z.array(z.string()),
  excludeCompanies: z.array(z.string()),
  notes: z.string().max(500, 'Keep notes under 500 characters.'),
});
type HintsForm = z.infer<typeof HintsFormSchema>;

export function GenerateIcpsDialog({
  open,
  onOpenChange,
  profileId,
  cost,
  onStarted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profileId: string;
  cost: ProfileIcps['nextGeneration'];
  onStarted: () => void;
}) {
  const { base } = useWorkspace();
  const [intentKey, setIntentKey] = useState(idempotencyKey);
  const form = useForm<HintsForm>({
    resolver: zodResolver(HintsFormSchema),
    defaultValues: {
      bestCustomers: [],
      dealSize: '',
      countries: [],
      excludeCompanies: [],
      notes: '',
    },
  });
  const { errors, isSubmitting } = form.formState;
  const submit = form.handleSubmit(async (v) => {
    try {
      await api(`${base}/business-profiles/${profileId}/icp-generations`, IcpGenerationSchema, {
        method: 'POST',
        body: {
          hints: {
            bestCustomers: v.bestCustomers,
            dealSize: v.dealSize.trim() || null,
            countries: v.countries,
            excludeCompanies: v.excludeCompanies,
            notes: v.notes.trim() || null,
          },
        },
        headers: { 'Idempotency-Key': intentKey },
      });
      toast.success('Generating ICPs');
      form.reset();
      onOpenChange(false);
      onStarted();
    } catch (error) {
      if (error instanceof ApiError && error.fieldErrors.some((f) => f.pointer === '/hints/notes'))
        form.setError('notes', { type: 'server', message: error.fieldErrors[0]!.message });
      else toast.error(errorMessage(error));
    } finally {
      setIntentKey(idempotencyKey());
    }
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Generate ICPs</DialogTitle>
          <DialogDescription>
            Optional hints make the proposals sharper. You review and edit every ICP before it is
            used.
          </DialogDescription>
        </DialogHeader>
        <form method="post" noValidate className="space-y-4" onSubmit={(e) => void submit(e)}>
          <Field label="Best current customers" hint="Names or domains">
            {(p) => (
              <Controller
                control={form.control}
                name="bestCustomers"
                render={({ field }) => (
                  <ChipInput
                    id={p.id}
                    label="Best current customers"
                    value={field.value}
                    onChange={field.onChange}
                    max={20}
                    maxLength={120}
                  />
                )}
              />
            )}
          </Field>
          <Field label="Typical deal size">
            {(p) => <Input {...p} placeholder="$10k a year" {...form.register('dealSize')} />}
          </Field>
          <Field label="Target countries" hint="Choose any countries you sell to">
            {(p) => (
              <Controller
                control={form.control}
                name="countries"
                render={({ field }) => (
                  <MultiSelect
                    id={p.id}
                    label="Target countries"
                    options={countryOptions()}
                    value={field.value}
                    onChange={field.onChange}
                    placeholder="Search countries…"
                    max={60}
                  />
                )}
              />
            )}
          </Field>
          <Field label="Companies to exclude" hint="Names or domains">
            {(p) => (
              <Controller
                control={form.control}
                name="excludeCompanies"
                render={({ field }) => (
                  <ChipInput
                    id={p.id}
                    label="Companies to exclude"
                    value={field.value}
                    onChange={field.onChange}
                    max={50}
                    maxLength={120}
                  />
                )}
              />
            )}
          </Field>
          <Field label="Notes" error={errors.notes?.message} hint="Up to 500 characters">
            {(p) => <Textarea {...p} rows={3} maxLength={500} {...form.register('notes')} />}
          </Field>
          <FormMessage tone="info">
            {cost.free
              ? `Free: ${cost.freeRemaining} free generation${cost.freeRemaining === 1 ? '' : 's'} left for this business.`
              : `This generation uses ${cost.credits} credits.`}
          </FormMessage>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 sm:min-h-9"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <SubmitButton
              className="min-h-11 sm:min-h-9"
              pending={isSubmitting}
              pendingLabel="Starting…"
            >
              {cost.free ? 'Generate ICPs' : `Use ${cost.credits} credits`}
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ------------------------------------------------------------------ editor (ICP-02, ICP-03)

const IcpFormSchema = z.object({
  name: z.string().trim().min(1, 'Name the ICP.').max(120),
  offeringIds: z.array(z.string()),
  firmographics: FirmographicsSchema,
  exclusions: ExclusionsSchema,
  painPoints: z.array(z.string()),
  buyingTriggers: z.array(z.string()),
  rationale: z.string().max(2000),
  personas: z.array(PersonaSchema).min(1, 'Keep at least one persona.').max(5),
  scoringWeights: ScoringWeightsSchema,
});
type IcpForm = z.infer<typeof IcpFormSchema>;

function toForm(icp: IcpDetail): IcpForm {
  return {
    name: icp.name,
    offeringIds: icp.offeringIds,
    firmographics: icp.firmographics,
    exclusions: icp.exclusions,
    painPoints: icp.painPoints,
    buyingTriggers: icp.buyingTriggers,
    rationale: icp.rationale ?? '',
    personas: icp.personas.map((p) => ({
      name: p.name,
      titleKeywords: p.titleKeywords,
      seniorities: p.seniorities,
      departments: p.departments,
      painPoints: p.painPoints,
      goals: p.goals,
    })),
    scoringWeights: icp.scoringWeights,
  };
}

/** Only top-level fields the user changed are sent. */
export function icpPatch(values: IcpForm, dirty: Partial<Record<keyof IcpForm, unknown>>) {
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(dirty) as Array<keyof IcpForm>) {
    if (!dirty[key]) continue;
    patch[key] = key === 'rationale' ? values.rationale.trim() || null : values[key];
  }
  return patch;
}

export function IcpEditorView({
  initial,
  offerings,
  fromSetup = false,
}: {
  initial: IcpDetail;
  offerings: OfferingSummary[];
  /** Opened from the guided setup (WS-08): show the way back. */
  fromSetup?: boolean;
}) {
  const { base, href } = useWorkspace();
  const canEdit = useCan('icp.edit');
  const canStartCampaign = useCan('campaigns.edit');
  const router = useRouter();
  const [icp, setIcp] = useState(initial);
  const [compareOpen, setCompareOpen] = useState(false);
  const [busy, setBusy] = useState<'activate' | 'archive' | null>(null);
  const readOnly = !canEdit || icp.status === 'ARCHIVED';
  const form = useForm<IcpForm>({
    resolver: zodResolver(IcpFormSchema),
    mode: 'onBlur',
    defaultValues: toForm(icp),
  });
  const personas = useFieldArray({ control: form.control, name: 'personas' });
  const { isDirty, dirtyFields, isSubmitting, errors } = form.formState;
  useUnsavedGuard(isDirty && !readOnly);

  const versions = useQuery({
    queryKey: ['icp-versions', icp.id],
    queryFn: () => api(`${base}/icps/${icp.id}/versions`, IcpVersionsSchema),
  });

  const save = form.handleSubmit(async (values) => {
    const parsed = UpdateIcpRequestSchema.safeParse(
      icpPatch(values, dirtyFields as Partial<Record<keyof IcpForm, unknown>>),
    );
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? 'Check the highlighted fields.');
      return;
    }
    try {
      const next = await api(`${base}/icps/${icp.id}`, IcpDetailSchema, {
        method: 'PATCH',
        body: parsed.data,
        headers: { 'If-Match': `W/"${icp.rowVersion}"` },
      });
      form.reset(toForm(next));
      if (next.id !== icp.id) {
        toast.success(
          `Saved as version ${next.version}. Version ${icp.version} stays active until you activate it.`,
        );
        router.push(href(`icps/${next.id}`));
      } else {
        setIcp(next);
        toast.success('ICP saved');
      }
      void versions.refetch();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'PRECONDITION_FAILED')
        toast.error('This ICP changed since you opened it. Reload to see the latest version.');
      else if (error instanceof ApiError && typeof error.extensions.draftVersionId === 'string') {
        toast.message('A newer draft of this ICP is open. Continuing there.');
        router.push(href(`icps/${error.extensions.draftVersionId}`));
      } else
        applyApiError(error, form.setError, [
          'name',
          'offeringIds',
          'personas',
          'firmographics',
          'exclusions',
          'scoringWeights',
        ]);
    }
  });

  const command = async (action: 'activate' | 'archive') => {
    setBusy(action);
    try {
      const next = await api(`${base}/icps/${icp.id}/${action}`, IcpDetailSchema, {
        method: 'POST',
        headers: { 'If-Match': `W/"${icp.rowVersion}"` },
      });
      setIcp(next);
      form.reset(toForm(next));
      void versions.refetch();
      router.refresh();
      toast.success(
        action === 'activate' ? `Version ${next.version} is now active` : 'ICP archived',
      );
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const disabled = readOnly;
  return (
    <div className="space-y-6">
      {fromSetup && (
        <Link
          href={href(`onboarding?profile=${icp.businessProfileId}`)}
          className="inline-flex min-h-11 items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden /> Back to setup
        </Link>
      )}
      <PageHeader
        title={icp.name}
        description={`Ideal customer profile · version ${icp.version}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={icp.status} />
            {icp.status === 'ACTIVE' && canStartCampaign && (
              <Button asChild className="min-h-11 sm:min-h-9">
                <Link href={href('campaigns/new')}>
                  <Sparkles aria-hidden /> Start a campaign
                </Link>
              </Button>
            )}
            {canEdit && icp.status !== 'ACTIVE' && (
              <Button
                className="min-h-11 sm:min-h-9"
                disabled={isDirty || busy !== null}
                onClick={() => void command('activate')}
                title={isDirty ? 'Save your changes first' : undefined}
              >
                <CheckCircle2 aria-hidden /> {icp.status === 'ARCHIVED' ? 'Reactivate' : 'Activate'}
              </Button>
            )}
            {canEdit && icp.status !== 'ARCHIVED' && (
              <Button
                variant="outline"
                className="min-h-11 sm:min-h-9"
                disabled={busy !== null}
                onClick={() => void command('archive')}
              >
                <Archive aria-hidden /> Archive
              </Button>
            )}
          </div>
        }
      />

      {icp.status === 'ACTIVE' && canEdit && (
        <FormMessage tone="info">
          {icp.draftVersionId ? (
            <>
              Version {icp.version + 1} is being edited.{' '}
              <Link className="underline" href={href(`icps/${icp.draftVersionId}`)}>
                Open the draft
              </Link>
            </>
          ) : (
            `This version is live. Saving changes creates version ${icp.version + 1}; this one stays active until you activate the new one.`
          )}
        </FormMessage>
      )}
      {icp.status === 'ARCHIVED' && (
        <FormMessage tone="info">
          This version is archived and read-only. Reactivate it to use it again.
        </FormMessage>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_280px]">
        <form
          method="post"
          noValidate
          onSubmit={(e) => void save(e)}
          className="min-w-0 space-y-6"
          aria-label="ICP"
        >
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Who this ICP is</CardTitle>
              <CardDescription>A short name and why this segment buys.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <Field label="Name" error={errors.name?.message}>
                {(p) => <Input {...p} disabled={disabled} {...form.register('name')} />}
              </Field>
              <Field label="Rationale">
                {(p) => (
                  <Textarea {...p} rows={3} disabled={disabled} {...form.register('rationale')} />
                )}
              </Field>
              {offerings.length > 0 && (
                <fieldset className="space-y-2">
                  <legend className="text-sm font-medium">Offerings for this ICP</legend>
                  <Controller
                    control={form.control}
                    name="offeringIds"
                    render={({ field }) => (
                      <div className="flex flex-wrap gap-2">
                        {offerings.map((o) => {
                          const on = field.value.includes(o.id);
                          return (
                            <Button
                              key={o.id}
                              type="button"
                              size="sm"
                              variant={on ? 'default' : 'outline'}
                              className="min-h-11 sm:min-h-8"
                              aria-pressed={on}
                              disabled={disabled}
                              onClick={() =>
                                field.onChange(
                                  on
                                    ? field.value.filter((x) => x !== o.id)
                                    : [...field.value, o.id],
                                )
                              }
                            >
                              {o.name}
                            </Button>
                          );
                        })}
                      </div>
                    )}
                  />
                </fieldset>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Companies</CardTitle>
              <CardDescription>Firmographics discovery will search with.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <Field label="Industries">
                {(p) => (
                  <Controller
                    control={form.control}
                    name="firmographics.industries"
                    render={({ field }) => (
                      <MultiSelect
                        id={p.id}
                        label="Industries"
                        options={industryOptions}
                        value={field.value}
                        onChange={field.onChange}
                        disabled={disabled}
                        max={20}
                        placeholder="Search industries…"
                      />
                    )}
                  />
                )}
              </Field>
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Company size (employees)</legend>
                <Controller
                  control={form.control}
                  name="firmographics.employeeRanges"
                  render={({ field }) => (
                    <div className="flex flex-wrap gap-2">
                      {EMPLOYEE_RANGES.map((r) => {
                        const on = field.value.includes(r);
                        return (
                          <Button
                            key={r}
                            type="button"
                            size="sm"
                            variant={on ? 'default' : 'outline'}
                            className="min-h-11 sm:min-h-8"
                            aria-pressed={on}
                            disabled={disabled}
                            onClick={() =>
                              field.onChange(
                                on
                                  ? field.value.filter((x) => x !== r)
                                  : EMPLOYEE_RANGES.filter(
                                      (x) => x === r || field.value.includes(x),
                                    ),
                              )
                            }
                          >
                            {r}
                          </Button>
                        );
                      })}
                    </div>
                  )}
                />
              </fieldset>
              <Field label="Countries" hint="Choose any countries you target">
                {(p) => (
                  <Controller
                    control={form.control}
                    name="firmographics.countries"
                    render={({ field }) => (
                      <MultiSelect
                        id={p.id}
                        label="Countries"
                        options={countryOptions()}
                        value={field.value}
                        onChange={field.onChange}
                        disabled={disabled}
                        max={60}
                        placeholder="Search countries…"
                      />
                    )}
                  />
                )}
              </Field>
              <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
                <Field label="Technologies">
                  {(p) => (
                    <Controller
                      control={form.control}
                      name="firmographics.technologies"
                      render={({ field }) => (
                        <ChipInput
                          id={p.id}
                          label="Technologies"
                          value={field.value}
                          onChange={field.onChange}
                          disabled={disabled}
                          max={20}
                          maxLength={60}
                        />
                      )}
                    />
                  )}
                </Field>
                <Field label="Keywords">
                  {(p) => (
                    <Controller
                      control={form.control}
                      name="firmographics.keywords"
                      render={({ field }) => (
                        <ChipInput
                          id={p.id}
                          label="Keywords"
                          value={field.value}
                          onChange={field.onChange}
                          disabled={disabled}
                          max={20}
                          maxLength={60}
                        />
                      )}
                    />
                  )}
                </Field>
              </div>
              <p className="rounded-md border border-dashed p-3 text-sm text-muted-foreground">
                Matching companies: see the live estimate when you run discovery from this ICP on
                the Find Leads page.
              </p>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Exclusions</CardTitle>
              <CardDescription>Companies the agent must leave out.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <Field label="Excluded domains" error={errors.exclusions?.domains?.message}>
                {(p) => (
                  <Controller
                    control={form.control}
                    name="exclusions.domains"
                    render={({ field }) => (
                      <ChipInput
                        id={p.id}
                        label="Excluded domains"
                        value={field.value}
                        onChange={(v) => field.onChange(v.map((d) => d.toLowerCase()))}
                        disabled={disabled}
                        max={200}
                        maxLength={120}
                        placeholder="competitor.com, then Enter"
                      />
                    )}
                  />
                )}
              </Field>
              <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
                <Field label="Excluded industries">
                  {(p) => (
                    <Controller
                      control={form.control}
                      name="exclusions.industries"
                      render={({ field }) => (
                        <MultiSelect
                          id={p.id}
                          label="Excluded industries"
                          options={industryOptions}
                          value={field.value}
                          onChange={field.onChange}
                          disabled={disabled}
                          max={20}
                        />
                      )}
                    />
                  )}
                </Field>
                <Field label="Excluded countries">
                  {(p) => (
                    <Controller
                      control={form.control}
                      name="exclusions.countries"
                      render={({ field }) => (
                        <MultiSelect
                          id={p.id}
                          label="Excluded countries"
                          options={countryOptions()}
                          value={field.value}
                          onChange={field.onChange}
                          disabled={disabled}
                          max={60}
                        />
                      )}
                    />
                  )}
                </Field>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Pains and triggers</CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-1 gap-5 md:grid-cols-2">
              <Field label="Pain points">
                {(p) => (
                  <Controller
                    control={form.control}
                    name="painPoints"
                    render={({ field }) => (
                      <ChipInput
                        id={p.id}
                        label="Pain points"
                        value={field.value}
                        onChange={field.onChange}
                        disabled={disabled}
                        max={12}
                        maxLength={200}
                      />
                    )}
                  />
                )}
              </Field>
              <Field label="Buying triggers">
                {(p) => (
                  <Controller
                    control={form.control}
                    name="buyingTriggers"
                    render={({ field }) => (
                      <ChipInput
                        id={p.id}
                        label="Buying triggers"
                        value={field.value}
                        onChange={field.onChange}
                        disabled={disabled}
                        max={12}
                        maxLength={200}
                      />
                    )}
                  />
                )}
              </Field>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex flex-col items-start justify-between gap-3 sm:flex-row">
              <div className="space-y-1.5">
                <CardTitle className="text-base">Buyer personas</CardTitle>
                <CardDescription>The people to reach at these companies.</CardDescription>
              </div>
              {!disabled && personas.fields.length < 5 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 sm:min-h-8"
                  onClick={() =>
                    personas.append({
                      name: '',
                      titleKeywords: [],
                      seniorities: [],
                      departments: [],
                      painPoints: [],
                      goals: [],
                    })
                  }
                >
                  <Plus aria-hidden /> Add persona
                </Button>
              )}
            </CardHeader>
            <CardContent className="space-y-4">
              {typeof errors.personas?.message === 'string' && (
                <p className="text-sm text-destructive-text">{errors.personas.message}</p>
              )}
              {personas.fields.map((item, i) => (
                <fieldset key={item.id} className="space-y-4 rounded-md border p-3">
                  <div className="flex items-start gap-2">
                    <Field
                      label={`Persona ${i + 1} name`}
                      className="min-w-0 flex-1"
                      error={errors.personas?.[i]?.name?.message}
                    >
                      {(p) => (
                        <Input
                          {...p}
                          disabled={disabled}
                          {...form.register(`personas.${i}.name`)}
                        />
                      )}
                    </Field>
                    {!disabled && personas.fields.length > 1 && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="mt-7 size-11 shrink-0 sm:size-9"
                        aria-label={`Remove persona ${i + 1}`}
                        onClick={() => personas.remove(i)}
                      >
                        <Trash2 aria-hidden />
                      </Button>
                    )}
                  </div>
                  <Field label="Job titles" error={errors.personas?.[i]?.titleKeywords?.message}>
                    {(p) => (
                      <Controller
                        control={form.control}
                        name={`personas.${i}.titleKeywords`}
                        render={({ field }) => (
                          <ChipInput
                            id={p.id}
                            label={`Persona ${i + 1} job titles`}
                            value={field.value}
                            onChange={field.onChange}
                            disabled={disabled}
                            max={15}
                          />
                        )}
                      />
                    )}
                  </Field>
                  <fieldset className="space-y-2">
                    <legend className="text-sm font-medium">Seniority</legend>
                    <Controller
                      control={form.control}
                      name={`personas.${i}.seniorities`}
                      render={({ field }) => (
                        <div className="flex flex-wrap gap-2">
                          {SENIORITIES.map((s) => {
                            const on = field.value.includes(s);
                            return (
                              <Button
                                key={s}
                                type="button"
                                size="sm"
                                variant={on ? 'default' : 'outline'}
                                className="min-h-11 sm:min-h-8"
                                aria-pressed={on}
                                disabled={disabled}
                                onClick={() =>
                                  field.onChange(
                                    on ? field.value.filter((x) => x !== s) : [...field.value, s],
                                  )
                                }
                              >
                                {SENIORITY_LABELS[s]}
                              </Button>
                            );
                          })}
                        </div>
                      )}
                    />
                  </fieldset>
                  <Field label="Departments">
                    {(p) => (
                      <Controller
                        control={form.control}
                        name={`personas.${i}.departments`}
                        render={({ field }) => (
                          <MultiSelect
                            id={p.id}
                            label={`Persona ${i + 1} departments`}
                            options={departmentOptions}
                            value={field.value}
                            onChange={field.onChange}
                            disabled={disabled}
                            max={8}
                          />
                        )}
                      />
                    )}
                  </Field>
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <Field label="Pains">
                      {(p) => (
                        <Controller
                          control={form.control}
                          name={`personas.${i}.painPoints`}
                          render={({ field }) => (
                            <ChipInput
                              id={p.id}
                              label={`Persona ${i + 1} pains`}
                              value={field.value}
                              onChange={field.onChange}
                              disabled={disabled}
                              max={8}
                              maxLength={200}
                            />
                          )}
                        />
                      )}
                    </Field>
                    <Field label="Goals">
                      {(p) => (
                        <Controller
                          control={form.control}
                          name={`personas.${i}.goals`}
                          render={({ field }) => (
                            <ChipInput
                              id={p.id}
                              label={`Persona ${i + 1} goals`}
                              value={field.value}
                              onChange={field.onChange}
                              disabled={disabled}
                              max={8}
                              maxLength={200}
                            />
                          )}
                        />
                      )}
                    </Field>
                  </div>
                </fieldset>
              ))}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base">Lead scoring</CardTitle>
              <CardDescription>
                Every lead gets a score from 0 to 100: how well the company fits, how well the
                person matches a persona, and how complete and verified the data is.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Controller
                control={form.control}
                name="scoringWeights"
                render={({ field }) => (
                  <ScoringWeightsField
                    value={field.value}
                    onChange={field.onChange}
                    disabled={disabled}
                  />
                )}
              />
            </CardContent>
          </Card>

          {!readOnly && (
            <div className="sticky bottom-[calc(3.5rem+1px+env(safe-area-inset-bottom))] -mx-4 flex sm:bottom-0 justify-end border-t bg-background/95 px-4 py-3 backdrop-blur sm:mx-0 sm:rounded-lg sm:border">
              <SubmitButton
                className="min-h-11 w-full sm:min-h-9 sm:w-auto"
                variant={isDirty ? 'default' : 'outline'}
                disabled={!isDirty}
                pending={isSubmitting}
              >
                {icp.status === 'ACTIVE' ? `Save as version ${icp.version + 1}` : 'Save changes'}
              </SubmitButton>
            </div>
          )}
        </form>

        <aside className="space-y-3" aria-label="Version history">
          {icp.status === 'ACTIVE' && <IcpScoringCard icpId={icp.id} />}
          <Card className="gap-3 py-4">
            <CardHeader className="px-4">
              <CardTitle className="flex items-center gap-2 text-base">
                <History className="size-4" aria-hidden /> History
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 px-4">
              {versions.data?.data.map((v) => (
                <Link
                  key={v.id}
                  href={href(`icps/${v.id}`)}
                  className={`flex min-h-11 items-center justify-between gap-2 rounded-md px-2 text-sm hover:bg-accent ${v.id === icp.id ? 'bg-accent font-medium' : ''}`}
                  aria-current={v.id === icp.id ? 'page' : undefined}
                >
                  <span>Version {v.version}</span>
                  <span className="flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">{formatDate(v.createdAt)}</span>
                    <Badge variant="outline">
                      {v.status === 'ACTIVE'
                        ? 'Active'
                        : v.status === 'DRAFT'
                          ? 'Draft'
                          : 'Archived'}
                    </Badge>
                  </span>
                </Link>
              )) ?? <p className="text-sm text-muted-foreground">Loading…</p>}
              {icp.previousVersionId && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 w-full sm:min-h-8"
                  onClick={() => setCompareOpen(true)}
                >
                  <GitCompare aria-hidden /> Compare with previous
                </Button>
              )}
            </CardContent>
          </Card>
        </aside>
      </div>
      {compareOpen && <CompareDialog icpId={icp.id} onClose={() => setCompareOpen(false)} />}
    </div>
  );
}

const FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  offeringIds: 'Offerings',
  'firmographics.industries': 'Industries',
  'firmographics.employeeRanges': 'Company size',
  'firmographics.revenueRanges': 'Revenue',
  'firmographics.countries': 'Countries',
  'firmographics.technologies': 'Technologies',
  'firmographics.keywords': 'Keywords',
  'exclusions.industries': 'Excluded industries',
  'exclusions.countries': 'Excluded countries',
  'exclusions.domains': 'Excluded domains',
  painPoints: 'Pain points',
  buyingTriggers: 'Buying triggers',
  rationale: 'Rationale',
  personas: 'Personas',
  scoringWeights: 'Scoring weights',
};

function show(field: string, value: unknown): string {
  if (value === null || value === undefined || (Array.isArray(value) && !value.length)) return '—';
  if (field === 'scoringWeights' && typeof value === 'object') {
    const w = value as Partial<ScoringWeights>;
    return `Fit ${w.fit ?? '?'} · Persona ${w.persona ?? '?'} · Data quality ${w.dataQuality ?? '?'}`;
  }
  if (field === 'personas' && Array.isArray(value))
    return value.map((p) => (p as { name?: string }).name ?? '').join(', ');
  if (field.endsWith('countries') && Array.isArray(value))
    return value.map((c) => countryName(String(c))).join(', ');
  return Array.isArray(value) ? value.join(', ') : String(value);
}

function CompareDialog({ icpId, onClose }: { icpId: string; onClose: () => void }) {
  const { base } = useWorkspace();
  const query = useQuery({
    queryKey: ['icp-compare', icpId],
    queryFn: () => api(`${base}/icps/${icpId}/compare`, IcpCompareSchema),
  });
  const data: IcpCompare | undefined = query.data;
  const rows = useMemo(() => data?.changes ?? [], [data]);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Compare with version {data?.previous?.version ?? '…'}</DialogTitle>
          <DialogDescription>Only the fields that changed are listed.</DialogDescription>
        </DialogHeader>
        {query.isError ? (
          <ErrorPanel onRetry={() => void query.refetch()} />
        ) : !data ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No changes.</p>
        ) : (
          <dl className="space-y-3">
            {rows.map((c) => (
              <div key={c.field} className="rounded-md border p-3 text-sm">
                <dt className="font-medium">{FIELD_LABELS[c.field] ?? c.field}</dt>
                <dd className="mt-1 grid grid-cols-1 gap-1 sm:grid-cols-2">
                  <span className="text-muted-foreground">
                    <span className="sr-only">Before: </span>
                    {show(c.field, c.before)}
                  </span>
                  <span>
                    <span className="sr-only">After: </span>
                    {show(c.field, c.after)}
                  </span>
                </dd>
              </div>
            ))}
          </dl>
        )}
      </DialogContent>
    </Dialog>
  );
}
