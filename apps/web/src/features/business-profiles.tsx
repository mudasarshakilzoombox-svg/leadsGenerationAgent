'use client';

// PRD BIZ-01 to BIZ-03 (P1.1): add a business by its website, watch the analysis, review and edit
// the extracted profile, confirm it ("Looks right"). Profiles are "projects" (ADR-0036).
import {
  type AnalysisRun,
  AnalysisRunSchema,
  type BusinessProfileDetail,
  BusinessProfileDetailSchema,
  type OfferingSummary,
  PASTED_TEXT_MAX,
  PASTED_TEXT_MIN,
  type LimitInfo,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Textarea } from '@lga/ui/components/input';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { Archive, ExternalLink, Globe, RefreshCw, RotateCcw } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { PageHeader, StatusBadge } from '@/components/data';
import { Field, FormMessage, SubmitButton } from '@/components/forms';
import { JobProgress } from '@/components/job-progress';
import { limitOfError, LimitReachedPanel } from '@/components/limits';
import { ConfirmDialog, ErrorPanel, LockedBanner } from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { ProfileReviewForm } from './profile-review-form';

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
  const { base } = useWorkspace();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [limit, setLimit] = useState<LimitInfo | null>(null);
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
      const reached = limitOfError(error);
      if (reached) {
        setLimit(reached);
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
          {limit && <LimitReachedPanel limit={limit} />}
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
