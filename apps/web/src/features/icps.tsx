'use client';

// PRD ICP-01 to ICP-03 (P1.3, ADR-0042): generate ICP proposals with hints, edit them with
// structured inputs, version (editing an active ICP creates the next version), activate, history
// and compare. Countries: the client chooses from all countries (owner decision 2026-11-30).
import dynamic from 'next/dynamic';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  DEPARTMENTS,
  EMPLOYEE_RANGES,
  ExclusionsSchema,
  FirmographicsSchema,
  type IcpDetail,
  IcpDetailSchema,
  INDUSTRIES,
  type OfferingSummary,
  PersonaSchema,
  SENIORITIES,
  SENIORITY_LABELS,
  ScoringWeightsSchema,
  UpdateIcpRequestSchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Input, Textarea } from '@lga/ui/components/input';
import { useQueryClient } from '@tanstack/react-query';
import { Archive, ArrowLeft, CheckCircle2, Plus, Sparkles, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Controller, useFieldArray, useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { PageHeader, StatusBadge } from '@/components/data';
import { applyApiError, Field, FormMessage, SubmitButton } from '@/components/forms';
import { ChipInput, MultiSelect, type Option } from '@/components/multi-select';
import { api } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { countryOptions } from '@/lib/countries';
import { useUnsavedGuard } from '@/lib/use-unsaved-guard';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { ScoringWeightsField } from './scoring';

const IcpScoringCard = dynamic(() => import('./icp-scoring-card').then((m) => m.IcpScoringCard), {
  ssr: false,
});
const IcpHistory = dynamic(() => import('./icp-history').then((m) => m.IcpHistory), { ssr: false });

// ------------------------------------------------------------------ options

const industryOptions: Option[] = INDUSTRIES.map((i) => ({ value: i, label: i }));
const departmentOptions: Option[] = DEPARTMENTS.map((d) => ({ value: d, label: d }));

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
  const queryClient = useQueryClient();
  const refreshHistory = () =>
    void queryClient.invalidateQueries({ queryKey: ['icp-versions', icp.id] });
  const [icp, setIcp] = useState(initial);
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
      refreshHistory();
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
      refreshHistory();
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
                                className="min-h-11 min-w-11 sm:min-h-8"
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
          <IcpHistory icp={icp} />
        </aside>
      </div>
    </div>
  );
}
