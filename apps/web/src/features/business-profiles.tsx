'use client';

// PRD BIZ-01 to BIZ-03 (P1.1): add a business by its website, watch the analysis, review and edit
// the extracted profile, confirm it ("Looks right"). Profiles are "projects" (ADR-0036).
import { zodResolver } from '@hookform/resolvers/zod';
import {
  type AnalysisRun,
  AnalysisRunSchema,
  type BusinessProfileDetail,
  BusinessProfileDetailSchema,
  CreateBusinessProfileResponseSchema,
  type EditableProfileField,
  type OfferingSummary,
  PASTED_TEXT_MAX,
  PASTED_TEXT_MIN,
  type ProofPoint,
  UpdateBusinessProfileRequestSchema,
  WebsiteInputSchema,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Input, Textarea } from '@lga/ui/components/input';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ExternalLink,
  Globe,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useFieldArray, useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { PageHeader, StatusBadge } from '@/components/data';
import { applyApiError, Field, FormMessage, SubmitButton } from '@/components/forms';
import { JobProgress } from '@/components/job-progress';
import {
  ConfirmDialog,
  ErrorPanel,
  LimitReachedPanel,
  LockedBanner,
  PermissionPanel,
} from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { rememberProject } from '@/lib/project-cookie';
import { useUnsavedGuard } from '@/lib/use-unsaved-guard';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { OfferingsEditor } from './offerings-editor';

const ACTIVE = new Set(['QUEUED', 'CRAWLING', 'EXTRACTING']);
export const isActive = (run: AnalysisRun | null | undefined) =>
  Boolean(run && ACTIVE.has(run.status));

/** PRD BIZ-02 AC2: the view updates at least every 5 seconds (3 s first, 5 s after 2 minutes). */
export function pollInterval(
  run: AnalysisRun | null | undefined,
  now = Date.now(),
): number | false {
  if (!isActive(run)) return false;
  return now - new Date(run!.createdAt).getTime() > 120_000 ? 5_000 : 3_000;
}

/**
 * Poll a profile while its analysis runs, and also while the profile itself still says
 * ANALYZING: the profile and its latest run are read separately, so a fast run can finish
 * between the two reads. The next poll settles it.
 */
export function profilePoll(
  profile: BusinessProfileDetail | undefined,
  now = Date.now(),
): number | false {
  return (
    pollInterval(profile?.latestAnalysis, now) || (profile?.status === 'ANALYZING' ? 3_000 : false)
  );
}

// ------------------------------------------------------------------ add a business (BIZ-01)

const CreateFormSchema = z.object({
  name: z.string().trim().min(1, 'Enter the business name.').max(120),
  websiteUrl: WebsiteInputSchema,
});
type CreateForm = z.infer<typeof CreateFormSchema>;

export function NewBusinessProfileView() {
  const { href } = useWorkspace();
  const router = useRouter();
  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <PageHeader
        title="Add your website"
        description="We read up to 25 pages of your site, then describe what you sell and who buys it. You review everything before it is used."
      />
      <CreateProfileForm
        onCreated={(profileId) => {
          router.push(href(`business-profiles/${profileId}`));
          router.refresh();
        }}
      />
    </div>
  );
}

/**
 * BIZ-01: name + website, then analyse (or enter the details manually). Shared by "Add business"
 * and the guided setup (WS-08), which prefills it from the workspace.
 */
export function CreateProfileForm({
  defaults = { name: '', websiteUrl: '' },
  onCreated,
}: {
  defaults?: CreateForm;
  onCreated: (profileId: string, analyze: boolean) => void;
}) {
  const { base, membership } = useWorkspace();
  const canEdit = useCan('business.edit');
  const [intentKey, setIntentKey] = useState(idempotencyKey);
  const [limit, setLimit] = useState<{ used: number; limit: number } | null>(null);
  const [manual, setManual] = useState(false);
  const form = useForm<CreateForm>({
    resolver: zodResolver(CreateFormSchema),
    mode: 'onBlur',
    defaultValues: defaults,
  });

  const submit = (analyze: boolean) =>
    form.handleSubmit(async (values) => {
      setManual(!analyze);
      try {
        const created = await api(
          `${base}/business-profiles`,
          CreateBusinessProfileResponseSchema,
          {
            method: 'POST',
            body: { ...values, analyze },
            headers: { 'Idempotency-Key': intentKey },
          },
        );
        rememberProject(membership.workspace.id, created.profile.id);
        toast.success(analyze ? 'Analysis started' : 'Business added');
        onCreated(created.profile.id, analyze);
      } catch (error) {
        setIntentKey(idempotencyKey());
        if (error instanceof ApiError && error.code === 'QUOTA_EXCEEDED') {
          const l = error.extensions.limit as { used: number; limit: number } | undefined;
          setLimit(l ?? { used: 0, limit: 0 });
          return;
        }
        applyApiError(error, form.setError, ['name', 'websiteUrl']);
      }
    });

  if (!canEdit) return <PermissionPanel what="adding businesses" />;
  if (limit)
    return (
      <LimitReachedPanel
        label="Business profile"
        used={limit.used}
        limit={limit.limit}
        isOwner={membership.roleKey === 'OWNER'}
        upgradeHref={`/${membership.workspace.slug}/billing#plans`}
      />
    );
  return (
    <Card>
      <CardContent className="pt-6">
        <form method="post" onSubmit={submit(true)} noValidate className="space-y-5">
          <Field label="Business name" error={form.formState.errors.name?.message}>
            {(p) => <Input {...p} autoComplete="organization" {...form.register('name')} />}
          </Field>
          <Field
            label="Website"
            error={form.formState.errors.websiteUrl?.message}
            hint="For example acme.com or https://www.acme.com"
          >
            {(p) => (
              <Input
                {...p}
                inputMode="url"
                autoComplete="url"
                placeholder="acme.com"
                {...form.register('websiteUrl')}
              />
            )}
          </Field>
          <FormMessage tone="info">
            The first analysis of each business is free. It usually takes under 3 minutes.
          </FormMessage>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 sm:min-h-9"
              disabled={form.formState.isSubmitting}
              onClick={() => void submit(false)()}
            >
              Enter details manually
            </Button>
            <SubmitButton
              className="min-h-11 sm:min-h-9"
              pending={form.formState.isSubmitting && !manual}
              pendingLabel="Starting…"
            >
              <Sparkles aria-hidden /> Analyze website
            </SubmitButton>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

// ------------------------------------------------------------------ profile page (BIZ-02, BIZ-03)

/** Progress view of one analysis (PRD §9: Reading site (n/25 pages) → Understanding business → Done). */
export function progressOf(run: AnalysisRun) {
  const reading = run.status === 'QUEUED' || run.status === 'CRAWLING';
  const total = Math.max(run.pagesDiscovered || run.maxPages, 1);
  const percent = reading
    ? 5 + (Math.min(run.pagesFetched, total) / total) * 55
    : run.status === 'EXTRACTING'
      ? 75
      : 100;
  const crawl = run.source === 'CRAWL';
  return {
    currentStep: reading ? 'reading' : run.status === 'EXTRACTING' ? 'understanding' : 'done-all',
    percent,
    steps: [
      {
        key: 'reading',
        label: crawl ? 'Reading site' : 'Reading your text',
        ...(crawl
          ? {
              detail:
                run.status === 'QUEUED'
                  ? 'Waiting to start'
                  : `${run.pagesFetched} of ${total} pages`,
            }
          : {}),
      },
      { key: 'understanding', label: 'Understanding business' },
      { key: 'done', label: 'Done' },
    ],
  };
}

export function BusinessProfileView({ initial }: { initial: BusinessProfileDetail }) {
  const canEdit = useCan('business.edit');
  const { profile, setProfile, refresh } = useProfile(initial);
  const run = profile.latestAnalysis;
  const running = isActive(run);
  const firstFailed = run?.status === 'FAILED' && !profile.lastAnalyzedAt;
  const archived = Boolean(profile.archivedAt);

  return (
    <div className="space-y-6">
      <PageHeader
        title={profile.name}
        description={profile.domain}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge
              status={profile.status}
              label={profile.status === 'READY' ? 'Confirmed' : undefined}
            />
            <a
              href={profile.websiteUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-11 items-center gap-1 text-sm text-muted-foreground hover:text-foreground sm:min-h-9"
            >
              <Globe className="size-4" aria-hidden /> Website
              <ExternalLink className="size-3" aria-hidden />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
            {canEdit && !running && !firstFailed && !archived && (
              <ReanalyzeButton profile={profile} onStarted={refresh} />
            )}
            {canEdit && !running && <ArchiveButton profile={profile} onDone={setProfile} />}
          </div>
        }
      />

      {archived && (
        <LockedBanner title="This business is archived">
          It is read-only and does not count towards your plan. Restore it to edit or analyse it.
        </LockedBanner>
      )}

      <ProfileAnalysisPanel initial={initial} />
    </div>
  );
}

/** Query of one profile, shared by every component that shows it (polls while analysing). */
function useProfile(initial: BusinessProfileDetail) {
  const { base, membership } = useWorkspace();
  const queryClient = useQueryClient();
  const queryKey = ['ws', membership.workspace.id, 'business-profile', initial.id];
  const query = useQuery({
    queryKey,
    queryFn: () => api(`${base}/business-profiles/${initial.id}`, BusinessProfileDetailSchema),
    initialData: initial,
    // The server just rendered this data: no refetch on mount; polling drives updates.
    staleTime: 10_000,
    refetchInterval: (q) => profilePoll(q.state.data),
  });
  return {
    profile: query.data,
    setProfile: (next: BusinessProfileDetail) => queryClient.setQueryData(queryKey, next),
    setOfferings: (offerings: OfferingSummary[]) =>
      queryClient.setQueryData<BusinessProfileDetail>(queryKey, (p) =>
        p ? { ...p, offerings } : p,
      ),
    refresh: () => queryClient.invalidateQueries({ queryKey }),
  };
}

/**
 * The analysis and review part of a business (BIZ-02, BIZ-03): progress while it runs, recovery
 * options when it fails, then the review form with "Looks right". Used by the profile page and
 * the guided setup (WS-08), which follows `onChange` to move on after confirmation.
 */
export function ProfileAnalysisPanel({
  initial,
  onChange,
}: {
  initial: BusinessProfileDetail;
  onChange?: (profile: BusinessProfileDetail) => void;
}) {
  const canEdit = useCan('business.edit');
  const { profile, setProfile, setOfferings, refresh } = useProfile(initial);
  const run = profile.latestAnalysis;
  const running = isActive(run);
  const firstFailed = run?.status === 'FAILED' && !profile.lastAnalyzedAt;
  const archived = Boolean(profile.archivedAt);
  const statusKey = `${profile.status}:${run?.status ?? ''}`;
  useEffect(() => {
    onChange?.(profile);
    // Only status changes matter to the caller, not every edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusKey]);

  return (
    <>
      {running && run && (
        <JobProgress
          title={profile.lastAnalyzedAt ? 'Re-analysing your website' : 'Analysing your website'}
          description="We read your pages, then describe your business for you to review."
          {...progressOf(run)}
        />
      )}

      {run?.status === 'FAILED' && (
        <AnalysisFailed run={run} profile={profile} canEdit={canEdit} onStarted={refresh} />
      )}

      {!running && !firstFailed && profile.status === 'DRAFT' && profile.lastAnalyzedAt && (
        <FormMessage tone="info">
          Check the details below, fix anything that is off, then confirm with Looks right.
        </FormMessage>
      )}

      {(!running || profile.lastAnalyzedAt) && (
        <ProfileReviewForm
          profile={profile}
          canEdit={canEdit && !running && !archived}
          onSaved={setProfile}
          onOfferings={setOfferings}
        />
      )}
    </>
  );
}

/** BIZ-06: archive frees a plan slot (with Undo); restore takes one back (limit panel on 402). */
function ArchiveButton({
  profile,
  onDone,
}: {
  profile: BusinessProfileDetail;
  onDone: (p: BusinessProfileDetail) => void;
}) {
  const { base, membership } = useWorkspace();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [limit, setLimit] = useState<{ used: number; limit: number } | null>(null);
  const archived = Boolean(profile.archivedAt);

  const call = async (action: 'archive' | 'unarchive', rowVersion: number) => {
    setPending(true);
    try {
      const next = await api(
        `${base}/business-profiles/${profile.id}/${action}`,
        BusinessProfileDetailSchema,
        {
          method: 'POST',
          headers: { 'If-Match': `W/"${rowVersion}"` },
        },
      );
      onDone(next);
      setOpen(false);
      router.refresh();
      if (action === 'archive')
        toast.success(`${profile.name} archived`, {
          action: { label: 'Undo', onClick: () => void call('unarchive', next.rowVersion) },
        });
      else toast.success(`${profile.name} restored`);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'QUOTA_EXCEEDED') {
        const l = error.extensions.limit as { used: number; limit: number } | undefined;
        setLimit(l ?? { used: 0, limit: 0 });
      } else if (error instanceof ApiError && error.code === 'PRECONDITION_FAILED') {
        toast.error('This business changed since you opened it. Reload and try again.');
      } else toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <Button
        variant="outline"
        className="min-h-11 sm:min-h-9"
        disabled={pending}
        onClick={() => (archived ? void call('unarchive', profile.rowVersion) : setOpen(true))}
      >
        {archived ? <RotateCcw aria-hidden /> : <Archive aria-hidden />}
        {archived ? 'Restore' : 'Archive'}
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={`Archive ${profile.name}?`}
        consequence="It becomes read-only and frees a slot on your plan. You can restore it later while you have a free slot."
        confirmLabel="Archive"
        onConfirm={() => void call('archive', profile.rowVersion)}
        pending={pending}
      />
      <Dialog open={limit !== null} onOpenChange={(o) => !o && setLimit(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>No free business slot</DialogTitle>
            <DialogDescription>
              Archive another business or upgrade to restore this one.
            </DialogDescription>
          </DialogHeader>
          {limit && (
            <LimitReachedPanel
              label="Business profile"
              used={limit.used}
              limit={limit.limit}
              isOwner={membership.roleKey === 'OWNER'}
              upgradeHref={`/${membership.workspace.slug}/billing#plans`}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function ReanalyzeButton({
  profile,
  onStarted,
}: {
  profile: BusinessProfileDetail;
  onStarted: () => Promise<unknown>;
}) {
  const { base } = useWorkspace();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [intentKey, setIntentKey] = useState(idempotencyKey);
  const cost = profile.nextAnalysis;
  const start = async () => {
    setPending(true);
    try {
      await api(`${base}/business-profiles/${profile.id}/analyze`, AnalysisRunSchema, {
        method: 'POST',
        body: {},
        headers: { 'Idempotency-Key': intentKey },
      });
      toast.success('Analysis started');
      setOpen(false);
      await onStarted();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setIntentKey(idempotencyKey());
      setPending(false);
    }
  };
  return (
    <>
      <Button variant="outline" className="min-h-11 sm:min-h-9" onClick={() => setOpen(true)}>
        <RefreshCw aria-hidden /> Re-analyze
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Re-analyze the website?"
        consequence={
          cost.free
            ? 'This analysis is free. Fields you edited are kept as they are.'
            : `This uses ${cost.credits} credits. Fields you edited are kept as they are; everything else is updated from the site.`
        }
        confirmLabel={cost.free ? 'Re-analyze' : `Use ${cost.credits} credits`}
        onConfirm={() => void start()}
        pending={pending}
        destructive={false}
      />
    </>
  );
}

function AnalysisFailed({
  run,
  profile,
  canEdit,
  onStarted,
}: {
  run: AnalysisRun;
  profile: BusinessProfileDetail;
  canEdit: boolean;
  onStarted: () => Promise<unknown>;
}) {
  const { base } = useWorkspace();
  const [paste, setPaste] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<'retry' | 'paste' | null>(null);
  const [intentKey, setIntentKey] = useState(idempotencyKey);
  const analyze = async (kind: 'retry' | 'paste') => {
    if (kind === 'paste' && text.trim().length < PASTED_TEXT_MIN) {
      setError(`Paste at least ${PASTED_TEXT_MIN} characters about the business.`);
      return;
    }
    setPending(kind);
    setError(null);
    try {
      await api(`${base}/business-profiles/${profile.id}/analyze`, AnalysisRunSchema, {
        method: 'POST',
        body: kind === 'paste' ? { pastedText: text } : {},
        headers: { 'Idempotency-Key': intentKey },
      });
      toast.success('Analysis started');
      setPaste(false);
      await onStarted();
    } catch (e) {
      if (e instanceof ApiError && e.fieldErrors.length) setError(e.fieldErrors[0]!.message);
      else toast.error(errorMessage(e));
    } finally {
      setIntentKey(idempotencyKey());
      setPending(null);
    }
  };
  const reanalysis = Boolean(profile.lastAnalyzedAt);
  return (
    <div className="space-y-4">
      <ErrorPanel
        title={reanalysis ? 'The re-analysis did not finish' : "We couldn't analyse this website"}
        message={`${run.errorMessage ?? 'Something went wrong.'} ${
          reanalysis
            ? 'Your profile below is unchanged.'
            : 'Try again, enter the details yourself below, or paste text about the business.'
        }`}
      />
      {canEdit && (
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button
            className="min-h-11 sm:min-h-9"
            onClick={() => void analyze('retry')}
            disabled={pending !== null}
          >
            <RefreshCw aria-hidden /> {pending === 'retry' ? 'Starting…' : 'Try again'}
          </Button>
          {!reanalysis && (
            <Button
              variant="outline"
              className="min-h-11 sm:min-h-9"
              onClick={() => setPaste((v) => !v)}
              aria-expanded={paste}
            >
              Paste text instead
            </Button>
          )}
          {!reanalysis && (
            <Button variant="ghost" className="min-h-11 sm:min-h-9" asChild>
              <a href="#profile-review">Enter details manually</a>
            </Button>
          )}
        </div>
      )}
      {paste && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Paste text about the business</CardTitle>
            <CardDescription>
              For example your About page, a product brochure or a short description. We analyse it
              like a page of your website.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form
              method="post"
              noValidate
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                void analyze('paste');
              }}
            >
              <Field
                label="Text"
                error={error ?? undefined}
                hint={`${text.trim().length} / ${PASTED_TEXT_MAX} characters, at least ${PASTED_TEXT_MIN}`}
              >
                {(p) => (
                  <Textarea
                    {...p}
                    rows={8}
                    maxLength={PASTED_TEXT_MAX}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                  />
                )}
              </Field>
              <div className="flex justify-end">
                <SubmitButton pending={pending === 'paste'} pendingLabel="Starting…">
                  Analyze text
                </SubmitButton>
              </div>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ review form (BIZ-03)

const lines = (value: string) =>
  value
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
const commaList = (value: string) =>
  value
    .split(',')
    .map((l) => l.trim())
    .filter(Boolean);

const ReviewFormSchema = z.object({
  name: z.string().trim().min(1, 'Enter the business name.').max(120),
  summary: z.string().max(800, 'Keep the summary under 800 characters.'),
  valueProposition: z.string().max(400, 'Keep this under 400 characters.'),
  industriesServed: z.string(),
  targetMarkets: z.string(),
  differentiators: z.string(),
  proofPoints: z.array(
    z.object({
      text: z.string().trim().min(1, 'Enter the proof point or remove it.').max(300),
      kind: z.string(),
      sourceUrl: z.string().nullable(),
      unverified: z.boolean(),
    }),
  ),
  toneDescription: z.string().max(300),
  toneTraits: z.string(),
  avoidPhrases: z
    .string()
    .refine((v) => lines(v).length <= 50, 'Up to 50 words or phrases.')
    .refine((v) => lines(v).every((l) => l.length <= 80), 'Keep each phrase under 80 characters.'),
  preferredCta: z.string().max(200, 'Keep the call to action under 200 characters.'),
  signature: z.string().max(1000, 'Keep the signature under 1,000 characters.'),
});
type ReviewForm = z.infer<typeof ReviewFormSchema>;

function toForm(p: BusinessProfileDetail): ReviewForm {
  return {
    name: p.name,
    summary: p.summary ?? '',
    valueProposition: p.valueProposition ?? '',
    industriesServed: p.industriesServed.join('\n'),
    targetMarkets: p.targetMarkets.join('\n'),
    differentiators: p.differentiators.join('\n'),
    proofPoints: p.proofPoints.map((pp) => ({
      text: pp.text,
      kind: pp.kind,
      sourceUrl: pp.sourceUrl,
      unverified: Boolean(pp.unverified),
    })),
    toneDescription: p.toneOfVoice?.description ?? '',
    toneTraits: p.toneOfVoice?.traits.join(', ') ?? '',
    avoidPhrases: p.brandVoice.avoidPhrases.join('\n'),
    preferredCta: p.brandVoice.preferredCta ?? '',
    signature: p.brandVoice.signature ?? '',
  };
}

export { toPatch as reviewPatch };

/** Only the fields the user changed are sent, so only those are marked "edited". */
function toPatch(values: ReviewForm, dirty: Partial<Record<keyof ReviewForm, unknown>>) {
  const patch: Record<string, unknown> = {};
  if (dirty.name) patch.name = values.name.trim();
  const voice: Record<string, unknown> = {};
  if (dirty.avoidPhrases) voice.avoidPhrases = lines(values.avoidPhrases);
  if (dirty.preferredCta) voice.preferredCta = values.preferredCta.trim() || null;
  if (dirty.signature) voice.signature = values.signature.trim() || null;
  if (Object.keys(voice).length) patch.brandVoice = voice;
  if (dirty.summary) patch.summary = values.summary.trim() || null;
  if (dirty.valueProposition) patch.valueProposition = values.valueProposition.trim() || null;
  if (dirty.industriesServed) patch.industriesServed = lines(values.industriesServed);
  if (dirty.targetMarkets) patch.targetMarkets = lines(values.targetMarkets);
  if (dirty.differentiators) patch.differentiators = lines(values.differentiators);
  if (dirty.proofPoints)
    patch.proofPoints = values.proofPoints.map((p) => ({
      text: p.text.trim(),
      kind: p.kind as ProofPoint['kind'],
      sourceUrl: p.sourceUrl,
    }));
  if (dirty.toneDescription || dirty.toneTraits)
    patch.toneOfVoice =
      values.toneDescription.trim() || values.toneTraits.trim()
        ? { description: values.toneDescription.trim(), traits: commaList(values.toneTraits) }
        : null;
  return patch;
}

function FieldTag({ field, edited }: { field: EditableProfileField; edited: Set<string> }) {
  return edited.has(field) ? (
    <Badge variant="outline" className="border-transparent bg-brand-soft text-brand-text">
      Edited
    </Badge>
  ) : null;
}

const TRAITS = ['friendly', 'formal', 'direct', 'warm', 'playful', 'expert'];

function ProfileReviewForm({
  profile,
  canEdit,
  onSaved,
  onOfferings,
}: {
  profile: BusinessProfileDetail;
  canEdit: boolean;
  onSaved: (p: BusinessProfileDetail) => void;
  onOfferings: (offerings: OfferingSummary[]) => void;
}) {
  const { base } = useWorkspace();
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const form = useForm<ReviewForm>({
    resolver: zodResolver(ReviewFormSchema),
    mode: 'onBlur',
    defaultValues: toForm(profile),
  });
  const proof = useFieldArray({ control: form.control, name: 'proofPoints' });
  const toneTraits = useWatch({ control: form.control, name: 'toneTraits' });
  const { isDirty, dirtyFields, isSubmitting, errors } = form.formState;
  const edited = new Set<string>(profile.editedFields);
  useUnsavedGuard(isDirty && canEdit);

  // A newer version from the server (analysis finished, someone else saved) replaces the form
  // only while the user has no unsaved changes.
  useEffect(() => {
    if (!form.formState.isDirty) form.reset(toForm(profile));
  }, [profile, form]);

  const save = form.handleSubmit(async (values) => {
    const patch = toPatch(values, dirtyFields as Partial<Record<keyof ReviewForm, unknown>>);
    const parsed = UpdateBusinessProfileRequestSchema.safeParse(patch);
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? 'Check the highlighted fields.');
      return;
    }
    try {
      const next = await api(
        `${base}/business-profiles/${profile.id}`,
        BusinessProfileDetailSchema,
        {
          method: 'PATCH',
          body: parsed.data,
          headers: { 'If-Match': `W/"${profile.rowVersion}"` },
        },
      );
      form.reset(toForm(next));
      onSaved(next);
      toast.success('Profile saved');
    } catch (error) {
      if (error instanceof ApiError && error.code === 'PRECONDITION_FAILED') {
        toast.error('This profile changed since you opened it. Reload to see the latest version.');
        return;
      }
      applyApiError(error, form.setError, [
        'name',
        'summary',
        'valueProposition',
        'industriesServed',
        'targetMarkets',
        'differentiators',
      ]);
    }
  });

  const confirm = async () => {
    setConfirming(true);
    try {
      const next = await api(
        `${base}/business-profiles/${profile.id}/confirm`,
        BusinessProfileDetailSchema,
        {
          method: 'POST',
        },
      );
      onSaved(next);
      toast.success('Profile confirmed');
      router.refresh();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setConfirming(false);
    }
  };

  const disabled = !canEdit;
  return (
    <form
      id="profile-review"
      method="post"
      noValidate
      onSubmit={save}
      className="space-y-6 scroll-mt-20"
      aria-label="Business profile"
    >
      <Card>
        <CardHeader>
          <CardTitle className="text-base">What the business does</CardTitle>
          <CardDescription>
            Used to write outreach and to build your ideal customer profile.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <Field label="Business name" error={errors.name?.message}>
            {(p) => <Input {...p} disabled={disabled} {...form.register('name')} />}
          </Field>
          <Field
            label="Summary"
            error={errors.summary?.message}
            hint={<FieldTag field="summary" edited={edited} />}
          >
            {(p) => <Textarea {...p} rows={4} disabled={disabled} {...form.register('summary')} />}
          </Field>
          <Field
            label="Value proposition"
            error={errors.valueProposition?.message}
            hint={<FieldTag field="valueProposition" edited={edited} />}
          >
            {(p) => (
              <Textarea
                {...p}
                rows={2}
                disabled={disabled}
                {...form.register('valueProposition')}
              />
            )}
          </Field>
        </CardContent>
      </Card>

      <OfferingsEditor profile={profile} canEdit={canEdit} onChange={onOfferings} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Customers and positioning</CardTitle>
          <CardDescription>One per line.</CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <Field
            label="Industries served"
            hint={<FieldTag field="industriesServed" edited={edited} />}
          >
            {(p) => (
              <Textarea
                {...p}
                rows={4}
                disabled={disabled}
                {...form.register('industriesServed')}
              />
            )}
          </Field>
          <Field label="Target markets" hint={<FieldTag field="targetMarkets" edited={edited} />}>
            {(p) => (
              <Textarea {...p} rows={4} disabled={disabled} {...form.register('targetMarkets')} />
            )}
          </Field>
          <Field
            label="Differentiators"
            className="md:col-span-2"
            hint={<FieldTag field="differentiators" edited={edited} />}
          >
            {(p) => (
              <Textarea {...p} rows={3} disabled={disabled} {...form.register('differentiators')} />
            )}
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-2">
          <div className="space-y-1.5">
            <CardTitle className="flex items-center gap-2 text-base">
              Proof points <FieldTag field="proofPoints" edited={edited} />
            </CardTitle>
            <CardDescription>Evidence from your site: results, customers, awards.</CardDescription>
          </div>
          {canEdit && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 sm:min-h-8"
              onClick={() =>
                proof.append(
                  { text: '', kind: 'other', sourceUrl: null, unverified: false },
                  { shouldFocus: true },
                )
              }
            >
              <Plus aria-hidden /> Add
            </Button>
          )}
        </CardHeader>
        <CardContent>
          {proof.fields.length === 0 ? (
            <p className="text-sm text-muted-foreground">No proof points yet.</p>
          ) : (
            <ul className="space-y-3">
              {proof.fields.map((item, i) => (
                <li key={item.id} className="space-y-2 rounded-md border p-3">
                  <div className="flex items-start gap-2">
                    <Field
                      label={`Proof point ${i + 1}`}
                      className="min-w-0 flex-1"
                      error={errors.proofPoints?.[i]?.text?.message}
                    >
                      {(p) => (
                        <Input
                          {...p}
                          disabled={disabled}
                          {...form.register(`proofPoints.${i}.text`)}
                        />
                      )}
                    </Field>
                    {canEdit && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="mt-7 size-11 shrink-0 sm:size-9"
                        onClick={() => proof.remove(i)}
                        aria-label={`Remove proof point ${i + 1}`}
                      >
                        <Trash2 aria-hidden />
                      </Button>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {item.unverified && <UnverifiedBadge />}
                    {item.sourceUrl ? (
                      <a
                        href={item.sourceUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-11 items-center gap-1 underline-offset-2 hover:underline sm:min-h-0"
                      >
                        Source: {new URL(item.sourceUrl).pathname}
                        <ExternalLink className="size-3" aria-hidden />
                        <span className="sr-only">(opens in a new tab)</span>
                      </a>
                    ) : (
                      <span>Added by you</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            Brand voice <FieldTag field="toneOfVoice" edited={edited} />
          </CardTitle>
          <CardDescription>
            How the business writes. Every draft for it follows this.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <Field label="Tone" error={errors.toneDescription?.message}>
            {(p) => (
              <Input
                {...p}
                placeholder="Warm, plain and to the point"
                disabled={disabled}
                {...form.register('toneDescription')}
              />
            )}
          </Field>
          <Field label="Traits" hint="Comma separated, or pick below">
            {(p) => <Input {...p} disabled={disabled} {...form.register('toneTraits')} />}
          </Field>
          {canEdit && (
            <div
              className="flex flex-wrap gap-2 md:col-span-2"
              role="group"
              aria-label="Add a tone trait"
            >
              {TRAITS.map((trait) => {
                const current = commaList(toneTraits);
                const on = current.some((t) => t.toLowerCase() === trait);
                return (
                  <Button
                    key={trait}
                    type="button"
                    variant={on ? 'default' : 'outline'}
                    size="sm"
                    className="min-h-11 sm:min-h-8"
                    aria-pressed={on}
                    onClick={() =>
                      form.setValue(
                        'toneTraits',
                        (on
                          ? current.filter((t) => t.toLowerCase() !== trait)
                          : [...current, trait]
                        ).join(', '),
                        { shouldDirty: true },
                      )
                    }
                  >
                    {trait}
                  </Button>
                );
              })}
            </div>
          )}
          <Field
            label="Words and phrases to avoid"
            className="md:col-span-2"
            error={errors.avoidPhrases?.message}
            hint="One per line. Drafts never use them."
          >
            {(p) => (
              <Textarea {...p} rows={3} disabled={disabled} {...form.register('avoidPhrases')} />
            )}
          </Field>
          <Field
            label="Preferred call to action"
            className="md:col-span-2"
            error={errors.preferredCta?.message}
          >
            {(p) => (
              <Input
                {...p}
                placeholder="Book a 15-minute call"
                disabled={disabled}
                {...form.register('preferredCta')}
              />
            )}
          </Field>
          <Field
            label="Email signature"
            className="md:col-span-2"
            error={errors.signature?.message}
          >
            {(p) => (
              <Textarea {...p} rows={4} disabled={disabled} {...form.register('signature')} />
            )}
          </Field>
        </CardContent>
      </Card>

      {canEdit && (
        <div className="sticky bottom-[calc(3.5rem+1px+env(safe-area-inset-bottom))] -mx-4 flex sm:bottom-0 flex-col-reverse gap-2 border-t bg-background/95 px-4 py-3 backdrop-blur sm:mx-0 sm:flex-row sm:justify-end sm:rounded-lg sm:border">
          {profile.status === 'DRAFT' && (
            <Button
              type="button"
              variant={isDirty ? 'outline' : 'default'}
              className="min-h-11 sm:min-h-9"
              disabled={isDirty || confirming}
              onClick={() => void confirm()}
              title={isDirty ? 'Save your changes first' : undefined}
            >
              <CheckCircle2 aria-hidden /> {confirming ? 'Confirming…' : 'Looks right'}
            </Button>
          )}
          <SubmitButton
            className="min-h-11 sm:min-h-9"
            variant={isDirty ? 'default' : 'outline'}
            disabled={!isDirty}
            pending={isSubmitting}
          >
            Save changes
          </SubmitButton>
        </div>
      )}
    </form>
  );
}

function UnverifiedBadge() {
  return (
    <Badge variant="outline" className="gap-1 border-transparent bg-warning/15 text-warning-text">
      <AlertTriangle className="size-3" aria-hidden /> Check this
      <span className="sr-only">: not found on the cited page</span>
    </Badge>
  );
}

/** Link card used on Project docs to reach a profile's review page. */
export function ReviewProfileLink({ href }: { href: string }) {
  return (
    <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8" asChild>
      <Link href={href}>Review profile</Link>
    </Button>
  );
}
