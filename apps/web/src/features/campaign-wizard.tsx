'use client';

// Campaign wizard (PRD CAM-01, CAM-02, CAM-03, CAM-06, CAM-07; ADR-0057). New campaigns start
// on Basics; once created, every step autosaves (800 ms debounce, If-Match on the campaign's row
// version). A concurrent change shows a reload prompt instead of overwriting. Review hosts the
// launch panel (drafts, launch checks, Launch or Submit for approval: P3.3, ADR-0058).
import {
  AUTONOMY_LABELS,
  type CampaignAutonomyLevel,
  type CampaignEnrollmentItem,
  CampaignEnrollmentItemSchema,
  type CampaignSetup,
  CampaignSetupSchema,
  type CampaignStepInput,
  type CreateCampaignRequest,
  ENROLLMENT_SKIP_LABELS,
  ENROLLMENT_TIERS,
  type EnrollmentPreview,
  EnrollmentPreviewSchema,
  EnrollmentResultSchema,
  type EnrollmentSkipReason,
  type EnrollmentSource,
  type EnrollmentTier,
  IcpOverviewSchema,
  LeadListItemSchema,
  MAX_MAILBOX_WEIGHT,
  MAX_SEQUENCE_STEPS,
  MAX_STEP_DELAY_DAYS,
  MAX_STEP_INSTRUCTIONS,
  MAX_TEMPLATE_BODY,
  MAX_TEMPLATE_SUBJECT,
  MERGE_FIELDS,
  type MergeField,
  MailboxListSchema,
  Page,
  ReplaceSequenceRequestSchema,
  SendWindowSchema,
  STEP_INTENT_LABELS,
  STEP_INTENTS,
  type StepIntent,
  type ThreadMode,
  type UpdateCampaignRequest,
  BusinessProfileDetailSchema,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Checkbox } from '@lga/ui/components/checkbox';
import { Input, Textarea } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { cn } from '@lga/ui/lib/utils';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  CircleAlert,
  Loader2,
  Monitor,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Users,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  type Column,
  DataTable,
  DetailList,
  LoadMore,
  PageHeader,
  StatusBadge,
} from '@/components/data';
import { Field, FormMessage, SubmitButton } from '@/components/forms';
import {
  ComingSoon,
  ConfirmDialog,
  EmptyState,
  ErrorPanel,
  PermissionPanel,
  TableSkeleton,
} from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatDateTime } from '@/lib/format';
import { PHASE } from '@/lib/navigation';
import { timeZones } from '@/lib/timezones';
import { useUnsavedGuard } from '@/lib/use-unsaved-guard';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { LaunchPanel } from './campaign-launch';
import { LeadRefillSection } from './lead-refill';

// ------------------------------------------------------------------ shared

export const WIZARD_STEPS = [
  { key: 'basics', label: 'Basics' },
  { key: 'leads', label: 'Leads' },
  { key: 'senders', label: 'Senders' },
  { key: 'schedule', label: 'Schedule' },
  { key: 'sequence', label: 'Sequence' },
  { key: 'review', label: 'Review' },
] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number]['key'];

/** Debounce for autosave (CAM-01 AC2). */
export const AUTOSAVE_MS = 800;

const DAYS = [
  { value: 1, label: 'Mon' },
  { value: 2, label: 'Tue' },
  { value: 3, label: 'Wed' },
  { value: 4, label: 'Thu' },
  { value: 5, label: 'Fri' },
  { value: 6, label: 'Sat' },
  { value: 7, label: 'Sun' },
];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function isStale(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'PRECONDITION_FAILED';
}

function stepIndex(key: string | null): number {
  const i = WIZARD_STEPS.findIndex((s) => s.key === key);
  return i < 0 ? 0 : i;
}

const toggleClass = (on: boolean) =>
  cn(
    'h-11 min-w-12 rounded-md border px-3 text-sm font-medium transition-colors sm:h-9',
    'focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:outline-none',
    'disabled:cursor-not-allowed disabled:opacity-60',
    on
      ? 'border-[var(--brand)] bg-[var(--brand)]/10 text-foreground'
      : 'bg-background text-muted-foreground hover:bg-accent',
  );

/** Active ICPs grouped by business profile (the campaign's basics). */
export function useActiveIcps() {
  const { base, membership } = useWorkspace();
  const query = useQuery({
    queryKey: ['ws', membership.workspace.id, 'icps'],
    queryFn: () => api(`${base}/icps`, IcpOverviewSchema),
  });
  const icps = useMemo(
    () =>
      (query.data?.profiles ?? []).flatMap((p) =>
        p.icps
          .filter((i) => i.status === 'ACTIVE')
          .map((i) => ({ id: i.id, name: i.name, profileId: p.id, profileName: p.name })),
      ),
    [query.data],
  );
  return { icps, query };
}

function useOfferings(profileId: string | null) {
  const { base, membership } = useWorkspace();
  return useQuery({
    queryKey: ['ws', membership.workspace.id, 'business-profile', profileId],
    queryFn: () => api(`${base}/business-profiles/${profileId}`, BusinessProfileDetailSchema),
    enabled: Boolean(profileId),
    select: (p) => p.offerings.filter((o) => !o.archived),
  });
}

const NO_OFFERING = '__none__';

export function BasicsFields({
  name,
  onName,
  nameError,
  icpId,
  onIcp,
  offeringId,
  onOffering,
  basicsEditable,
  disabled,
}: {
  name: string;
  onName: (v: string) => void;
  nameError?: string | undefined;
  icpId: string;
  onIcp: (icp: { id: string; profileId: string }) => void;
  offeringId: string | null;
  onOffering: (id: string | null) => void;
  basicsEditable: boolean;
  disabled: boolean;
}) {
  const { href } = useWorkspace();
  const { icps, query } = useActiveIcps();
  const selected = icps.find((i) => i.id === icpId);
  const offerings = useOfferings(selected?.profileId ?? null);
  return (
    <div className="space-y-4">
      <Field label="Campaign name" error={nameError}>
        {(p) => (
          <Input
            {...p}
            value={name}
            maxLength={120}
            disabled={disabled}
            onChange={(e) => onName(e.target.value)}
            className="h-11 sm:h-9"
          />
        )}
      </Field>
      {query.isPending ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden /> Loading ICPs…
        </p>
      ) : query.isError ? (
        <ErrorPanel onRetry={() => void query.refetch()} />
      ) : icps.length === 0 ? (
        <FormMessage>
          Activate an ICP first: a campaign targets the leads of one ICP.{' '}
          <Link className="underline" href={href('icp')}>
            Open Project docs
          </Link>
        </FormMessage>
      ) : (
        <Field
          label="ICP"
          hint={
            basicsEditable
              ? 'The business and the ideal customer this campaign targets.'
              : 'Fixed once the campaign is submitted.'
          }
        >
          {(p) => (
            <Select
              value={icpId}
              disabled={disabled || !basicsEditable}
              onValueChange={(v) => {
                const icp = icps.find((i) => i.id === v);
                if (icp) onIcp({ id: icp.id, profileId: icp.profileId });
              }}
            >
              <SelectTrigger
                id={p.id}
                aria-describedby={p['aria-describedby']}
                className="h-11 w-full sm:h-9"
              >
                <SelectValue placeholder="Choose an ICP" />
              </SelectTrigger>
              <SelectContent>
                {icps.map((i) => (
                  <SelectItem key={i.id} value={i.id}>
                    {i.name} · {i.profileName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
      )}
      {selected && (
        <Field label="Offering (optional)" hint="What the emails focus on. Leave empty for all.">
          {(p) => (
            <Select
              value={offeringId ?? NO_OFFERING}
              disabled={disabled || !basicsEditable || offerings.isPending}
              onValueChange={(v) => onOffering(v === NO_OFFERING ? null : v)}
            >
              <SelectTrigger
                id={p.id}
                aria-describedby={p['aria-describedby']}
                className="h-11 w-full sm:h-9"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_OFFERING}>All offerings</SelectItem>
                {(offerings.data ?? []).map((o) => (
                  <SelectItem key={o.id} value={o.id}>
                    {o.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
      )}
    </div>
  );
}

export function DesktopHint() {
  return (
    <p className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground md:hidden">
      <Monitor className="size-4 shrink-0" aria-hidden />
      Building a campaign works best on a larger screen. Everything still works here.
    </p>
  );
}

// ------------------------------------------------------------------ new campaign

/** `campaigns/new`: Basics only; the first save creates the Draft and opens the editor. */
export function NewCampaignView({ embedded = false }: { embedded?: boolean } = {}) {
  const { base, href, project } = useWorkspace();
  const router = useRouter();
  const canEdit = useCan('campaigns.edit');
  const { icps } = useActiveIcps();
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<{ id: string; profileId: string } | null>(null);
  const [offeringId, setOfferingId] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string>();
  const [key] = useState(idempotencyKey);
  // Default to the first active ICP of the selected project (ADR-0036).
  const fallback = icps.find((i) => i.profileId === project?.id) ?? icps[0];
  const icp = picked ?? (fallback ? { id: fallback.id, profileId: fallback.profileId } : null);

  const create = useMutation({
    mutationFn: (body: CreateCampaignRequest) =>
      api(`${base}/campaigns`, CampaignSetupSchema, {
        method: 'POST',
        body,
        headers: { 'idempotency-key': key },
      }),
    onSuccess: (setup) => {
      toast.success('Draft campaign created.');
      router.push(href(`campaigns/${setup.id}/edit?step=leads`));
    },
    onError: (e) => {
      const field = e instanceof ApiError ? e.fieldErrors.find((f) => f.pointer === '/name') : null;
      if (field) setNameError(field.message);
      else toast.error(errorMessage(e));
    },
  });

  if (!canEdit) {
    return (
      <div className="space-y-6">
        {!embedded && (
          <PageHeader title="New campaign" back={{ href: href('campaigns'), label: 'Campaigns' }} />
        )}
        <PermissionPanel what="creating campaigns" />
      </div>
    );
  }
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      {!embedded && (
        <PageHeader
          title="New campaign"
          description="Pick who to target. Leads, senders, schedule and the sequence come next."
          back={{ href: href('campaigns'), label: 'Campaigns' }}
        />
      )}
      <DesktopHint />
      <WizardStepper current={0} />
      <Card>
        <CardContent className="pt-6">
          <form
            method="post"
            noValidate
            className="space-y-6"
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = name.trim();
              if (!trimmed) return setNameError('Give the campaign a name.');
              if (!icp) return;
              setNameError(undefined);
              create.mutate({
                name: trimmed,
                businessProfileId: icp.profileId,
                icpId: icp.id,
                ...(offeringId ? { offeringId } : {}),
              });
            }}
          >
            <BasicsFields
              name={name}
              onName={(v) => {
                setName(v);
                if (v.trim()) setNameError(undefined);
              }}
              nameError={nameError}
              icpId={icp?.id ?? ''}
              onIcp={(next) => {
                if (next.profileId !== icp?.profileId) setOfferingId(null);
                setPicked(next);
              }}
              offeringId={offeringId}
              onOffering={setOfferingId}
              basicsEditable
              disabled={create.isPending}
            />
            <div className="flex justify-end">
              <SubmitButton pending={create.isPending} pendingLabel="Creating…" disabled={!icp}>
                Create draft
              </SubmitButton>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

// ------------------------------------------------------------------ stepper

function WizardStepper({
  current,
  onSelect,
}: {
  current: number;
  onSelect?: (key: WizardStep) => void;
}) {
  return (
    <nav aria-label="Campaign setup" className="space-y-2">
      <p className="text-sm font-medium sm:hidden">
        Step {current + 1} of {WIZARD_STEPS.length}: {WIZARD_STEPS[current]!.label}
      </p>
      <ol className="grid grid-cols-6 gap-1.5 sm:gap-2">
        {WIZARD_STEPS.map((step, i) => {
          const active = i === current;
          const done = i < current;
          const content = (
            <>
              <span
                className={cn(
                  'block h-1.5 w-full rounded-full',
                  done ? 'bg-success' : active ? 'bg-brand' : 'bg-muted',
                )}
                aria-hidden
              />
              <span
                className={cn(
                  'mt-2 hidden items-center gap-1.5 text-sm sm:flex',
                  active ? 'font-medium' : 'text-muted-foreground',
                )}
              >
                {done && <Check className="size-4 shrink-0 text-success" aria-hidden />}
                <span className="truncate">{step.label}</span>
              </span>
              <span className="sr-only sm:hidden">{step.label}</span>
            </>
          );
          return (
            <li key={step.key} className="min-w-0">
              {onSelect ? (
                <button
                  type="button"
                  aria-current={active ? 'step' : undefined}
                  onClick={() => onSelect(step.key)}
                  className="flex min-h-11 w-full flex-col justify-center rounded-md text-left focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:outline-none"
                >
                  {content}
                </button>
              ) : (
                <span aria-current={active ? 'step' : undefined} className="block">
                  {content}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

// ------------------------------------------------------------------ autosave

type SaveState = 'idle' | 'saving' | 'saved' | 'error';

/**
 * Queues PATCH fields and saves them after a pause (AUTOSAVE_MS). Saves run one at a time with
 * the latest row version as If-Match; a 412 marks the editor stale.
 */
export function useCampaignAutosave(initial: CampaignSetup) {
  const { base } = useWorkspace();
  const [setup, setSetup] = useState(initial);
  const [state, setState] = useState<SaveState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [dirty, setDirty] = useState(false);
  const version = useRef(initial.rowVersion);
  const pending = useRef<UpdateCampaignRequest>({});
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const running = useRef<Promise<void> | null>(null);
  const url = `${base}/campaigns/${initial.id}`;

  const replace = useCallback((next: CampaignSetup) => {
    version.current = next.rowVersion;
    setSetup(next);
  }, []);

  const flush = useCallback(async (): Promise<void> => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    while (running.current) await running.current.catch(() => undefined);
    const patch = pending.current;
    if (Object.keys(patch).length === 0) {
      setDirty(false);
      return;
    }
    pending.current = {};
    setState('saving');
    const run = (async () => {
      try {
        const next = await api(url, CampaignSetupSchema, {
          method: 'PATCH',
          body: patch,
          headers: { 'if-match': `W/"${version.current}"` },
        });
        replace(next);
        setError(null);
        setState('saved');
      } catch (e) {
        if (isStale(e)) setStale(true);
        setError(errorMessage(e));
        setState('error');
        throw e;
      } finally {
        running.current = null;
        setDirty(Object.keys(pending.current).length > 0);
      }
    })();
    running.current = run;
    await run;
  }, [replace, url]);

  const queue = useCallback(
    (patch: UpdateCampaignRequest, delay = AUTOSAVE_MS) => {
      pending.current = { ...pending.current, ...patch };
      setDirty(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => void flush().catch(() => undefined), delay);
    },
    [flush],
  );

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  return {
    setup,
    replace,
    queue,
    flush,
    state,
    error,
    stale,
    markStale: () => setStale(true),
    dirty,
    version,
  };
}
type Autosave = ReturnType<typeof useCampaignAutosave>;

function SaveIndicator({
  state,
  error,
  dirty,
}: {
  state: SaveState;
  error: string | null;
  dirty: boolean;
}) {
  if (state === 'saving' || (dirty && state !== 'error')) {
    return (
      <span
        role="status"
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground"
      >
        <Loader2 className="size-4 animate-spin" aria-hidden /> Saving…
      </span>
    );
  }
  if (state === 'error') {
    return (
      <span role="alert" className="inline-flex items-center gap-1.5 text-sm text-destructive">
        <CircleAlert className="size-4" aria-hidden /> Couldn&apos;t save{error ? `: ${error}` : ''}
      </span>
    );
  }
  if (state === 'saved') {
    return (
      <span
        role="status"
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground"
      >
        <CheckCircle2 className="size-4 text-success" aria-hidden /> Saved
      </span>
    );
  }
  return null;
}

// ------------------------------------------------------------------ editor

export function CampaignEditor({ initial }: { initial: CampaignSetup }) {
  const { href } = useWorkspace();
  const canEdit = useCan('campaigns.edit');
  const search = useSearchParams();
  const [current, setCurrent] = useState(() => stepIndex(search.get('step')));
  const auto = useCampaignAutosave(initial);
  const [sequenceDirty, setSequenceDirty] = useState(false);
  useUnsavedGuard(auto.dirty || sequenceDirty);
  const { setup } = auto;

  const go = (key: WizardStep) => {
    void auto.flush().catch(() => undefined);
    setCurrent(stepIndex(key));
    // Shallow: the step lives in the URL for reloads and links, without a server round trip.
    window.history.replaceState(null, '', `?step=${key}`);
  };

  if (!canEdit) {
    return (
      <div className="space-y-6">
        <PageHeader
          title={setup.name}
          back={{ href: href(`campaigns/${setup.id}`), label: 'Campaign' }}
        />
        <PermissionPanel what="editing campaigns" />
      </div>
    );
  }
  const step = WIZARD_STEPS[current]!.key;
  const locked = !setup.editable.settings;
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <PageHeader
        title={setup.name}
        description={`${setup.businessProfile.name} · ${setup.icp.name}`}
        back={{ href: href(`campaigns/${setup.id}`), label: 'Campaign' }}
        actions={
          <div className="flex flex-wrap items-center gap-3">
            <SaveIndicator state={auto.state} error={auto.error} dirty={auto.dirty} />
            <StatusBadge status={setup.status} />
          </div>
        }
      />
      {auto.stale && (
        <FormMessage tone="error">
          <span className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <span>Someone else changed this campaign. Reload to see the latest version.</span>
            <Button
              variant="outline"
              className="h-11 shrink-0 sm:h-9"
              onClick={() => window.location.reload()}
            >
              <RefreshCw aria-hidden /> Reload
            </Button>
          </span>
        </FormMessage>
      )}
      <StatusNote setup={setup} />
      <DesktopHint />
      <WizardStepper current={current} onSelect={go} />
      <fieldset disabled={auto.stale || locked} className="min-w-0 space-y-6">
        {step === 'basics' && <BasicsStep auto={auto} />}
        {step === 'leads' && <LeadsStep auto={auto} />}
        {step === 'senders' && <SendersStep auto={auto} />}
        {step === 'schedule' && <ScheduleStep auto={auto} />}
        {step === 'sequence' && <SequenceStep auto={auto} onDirty={setSequenceDirty} />}
        {step === 'review' && <ReviewStep auto={auto} onSelect={go} />}
      </fieldset>
      <div className="flex justify-between gap-3">
        <Button
          variant="outline"
          className="h-11 sm:h-9"
          disabled={current === 0}
          onClick={() => go(WIZARD_STEPS[Math.max(0, current - 1)]!.key)}
        >
          Back
        </Button>
        {current < WIZARD_STEPS.length - 1 && (
          <Button className="h-11 sm:h-9" onClick={() => go(WIZARD_STEPS[current + 1]!.key)}>
            Next: {WIZARD_STEPS[current + 1]!.label}
          </Button>
        )}
      </div>
    </div>
  );
}

function StatusNote({ setup }: { setup: CampaignSetup }) {
  const s = setup.status;
  if (s === 'DRAFT') return null;
  const text =
    s === 'PENDING_APPROVAL' || s === 'SCHEDULED'
      ? 'Changing leads, senders or the sequence sends this campaign back to Draft. It then needs approval again.'
      : s === 'ACTIVE' || s === 'PAUSED'
        ? 'This campaign is running: you can rename it, change the schedule and add leads.'
        : 'This campaign is finished and can no longer be changed.';
  return (
    <p className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/5 px-3 py-2 text-sm">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
      {text}
    </p>
  );
}

function StepCard({
  title,
  description,
  children,
  actions,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <CardTitle className="text-base">
            <h2>{title}</h2>
          </CardTitle>
          {description && <CardDescription>{description}</CardDescription>}
        </div>
        {actions}
      </CardHeader>
      <CardContent className="space-y-4">{children}</CardContent>
    </Card>
  );
}

// ------------------------------------------------------------------ 1 basics

function BasicsStep({ auto }: { auto: Autosave }) {
  const { setup, queue } = auto;
  const [name, setName] = useState(setup.name);
  const [nameError, setNameError] = useState<string>();
  const [icpId, setIcpId] = useState(setup.icp.id);
  const [offeringId, setOfferingId] = useState(setup.offering?.id ?? null);
  return (
    <StepCard title="Basics" description="The campaign's name, who it targets and its autonomy.">
      <BasicsFields
        name={name}
        onName={(v) => {
          setName(v);
          if (!v.trim()) return setNameError('Give the campaign a name.');
          setNameError(undefined);
          queue({ name: v.trim() });
        }}
        nameError={nameError}
        icpId={icpId}
        onIcp={(icp) => {
          const profileChanged = icp.profileId !== setup.businessProfile.id;
          setIcpId(icp.id);
          if (profileChanged) setOfferingId(null);
          queue(
            {
              businessProfileId: icp.profileId,
              icpId: icp.id,
              ...(profileChanged ? { offeringId: null } : {}),
            },
            0,
          );
        }}
        offeringId={offeringId}
        onOffering={(id) => {
          setOfferingId(id);
          queue({ offeringId: id }, 0);
        }}
        basicsEditable={setup.editable.basics}
        disabled={false}
      />
      <Field
        label="Autonomy"
        hint="How much the agent may do on its own. Your plan sets the levels you can pick."
      >
        {(p) => (
          <Select
            value={setup.autonomyLevel}
            onValueChange={(v) => queue({ autonomyLevel: v as CampaignAutonomyLevel }, 0)}
          >
            <SelectTrigger
              id={p.id}
              aria-describedby={p['aria-describedby']}
              className="h-11 w-full sm:h-9"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {setup.allowedAutonomy.map((level) => (
                <SelectItem key={level} value={level}>
                  {level} · {AUTONOMY_LABELS[level]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </Field>
    </StepCard>
  );
}

// ------------------------------------------------------------------ 2 leads

type SourceKind = 'list' | 'tiers';

function SkipList({ skipped }: { skipped: Partial<Record<EnrollmentSkipReason, number>> }) {
  const entries = Object.entries(skipped) as Array<[EnrollmentSkipReason, number]>;
  if (entries.length === 0) return null;
  return (
    <ul className="space-y-1 text-sm" aria-label="Skipped leads by reason">
      {entries.map(([reason, n]) => (
        <li key={reason} className="flex items-center justify-between gap-3">
          <span className="text-muted-foreground">{ENROLLMENT_SKIP_LABELS[reason]}</span>
          <span className="tabular font-medium">{n}</span>
        </li>
      ))}
    </ul>
  );
}

/** Preview → confirm enrollment (CAM-02 AC2), shared with "Add to campaign". */
export function EnrollmentPreviewPanel({ preview }: { preview: EnrollmentPreview }) {
  const skippedTotal = Object.values(preview.skipped).reduce((s, n) => s + n, 0);
  return (
    <div className="space-y-3 rounded-lg border bg-muted/30 p-4" role="status">
      <p className="text-sm">
        <span className="font-semibold">{preview.eligible}</span> of {preview.total} can be
        enrolled.
        {skippedTotal > 0 && ` ${skippedTotal} will be skipped:`}
      </p>
      <SkipList skipped={preview.skipped} />
      {preview.truncated && (
        <p className="text-xs text-muted-foreground">
          Only the first 10,000 contacts are considered in one go. Enroll again for the rest.
        </p>
      )}
    </div>
  );
}

function LeadsStep({ auto }: { auto: Autosave }) {
  const { base, membership, href } = useWorkspace();
  const { setup, replace } = auto;
  const qc = useQueryClient();
  const [kind, setKind] = useState<SourceKind>('tiers');
  const [listId, setListId] = useState('');
  const [tiers, setTiers] = useState<EnrollmentTier[]>(['A', 'B']);
  const [preview, setPreview] = useState<EnrollmentPreview | null>(null);
  const [key, setKey] = useState(idempotencyKey);
  const lists = useQuery({
    queryKey: ['ws', membership.workspace.id, 'lead-lists'],
    queryFn: () => api(`${base}/lead-lists`, Page(LeadListItemSchema)),
  });
  const source: EnrollmentSource | null =
    kind === 'list'
      ? listId
        ? { kind: 'list', leadListId: listId }
        : null
      : tiers.length > 0
        ? { kind: 'tiers', tiers }
        : null;
  const campaignUrl = `${base}/campaigns/${setup.id}`;
  const enrollmentsKey = ['ws', membership.workspace.id, 'campaign-enrollments', setup.id];

  const refresh = async () => {
    replace(await api(`${campaignUrl}/setup`, CampaignSetupSchema));
    await qc.invalidateQueries({ queryKey: enrollmentsKey });
  };
  const check = useMutation({
    mutationFn: (s: EnrollmentSource) =>
      api(`${campaignUrl}/enrollments/preview`, EnrollmentPreviewSchema, {
        method: 'POST',
        body: { source: s },
      }),
    onSuccess: (p) => {
      setPreview(p);
      setKey(idempotencyKey());
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const enroll = useMutation({
    mutationFn: (s: EnrollmentSource) =>
      api(`${campaignUrl}/enrollments`, EnrollmentResultSchema, {
        method: 'POST',
        body: { source: s },
        headers: { 'idempotency-key': key },
      }),
    onSuccess: async (r) => {
      toast.success(
        `${plural(r.enrolled, 'lead')} enrolled.${r.leadsCreated ? ` ${plural(r.leadsCreated, 'new lead')} created.` : ''}`,
      );
      setPreview(null);
      await refresh();
    },
    onError: (e) => {
      if (isStale(e)) auto.markStale();
      toast.error(errorMessage(e));
    },
  });

  return (
    <>
      <StepCard
        title="Leads"
        description="Add leads from a list or by score tier. Leads that can't be emailed are skipped and counted."
      >
        {!setup.editable.addLeads ? (
          <FormMessage>Leads can no longer be added to this campaign.</FormMessage>
        ) : (
          <>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Lead source">
              <button
                type="button"
                aria-pressed={kind === 'tiers'}
                className={toggleClass(kind === 'tiers')}
                onClick={() => {
                  setKind('tiers');
                  setPreview(null);
                }}
              >
                By score tier
              </button>
              <button
                type="button"
                aria-pressed={kind === 'list'}
                className={toggleClass(kind === 'list')}
                onClick={() => {
                  setKind('list');
                  setPreview(null);
                }}
              >
                From a lead list
              </button>
            </div>
            {kind === 'tiers' ? (
              <div className="space-y-2">
                <p className="text-sm font-medium" id="tiers-label">
                  Leads of {setup.icp.name} in tiers
                </p>
                <div className="flex flex-wrap gap-2" role="group" aria-labelledby="tiers-label">
                  {ENROLLMENT_TIERS.map((t) => {
                    const on = tiers.includes(t);
                    return (
                      <button
                        key={t}
                        type="button"
                        aria-pressed={on}
                        className={toggleClass(on)}
                        onClick={() => {
                          setPreview(null);
                          setTiers(on ? tiers.filter((x) => x !== t) : [...tiers, t]);
                        }}
                      >
                        {t === 'UNSCORED' ? 'Not scored' : `Tier ${t}`}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : lists.isPending ? (
              <p className="text-sm text-muted-foreground">Loading lists…</p>
            ) : (lists.data?.data.length ?? 0) === 0 ? (
              <FormMessage>
                No lead lists yet.{' '}
                <Link className="underline" href={href('lead-lists')}>
                  Create one in Lead lists
                </Link>
              </FormMessage>
            ) : (
              <Field label="Lead list">
                {(p) => (
                  <Select
                    value={listId}
                    onValueChange={(v) => {
                      setListId(v);
                      setPreview(null);
                    }}
                  >
                    <SelectTrigger id={p.id} className="h-11 w-full sm:h-9">
                      <SelectValue placeholder="Choose a list" />
                    </SelectTrigger>
                    <SelectContent>
                      {lists.data!.data.map((l) => (
                        <SelectItem key={l.id} value={l.id}>
                          {l.name} ({l.membersCount})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
            )}
            {preview && <EnrollmentPreviewPanel preview={preview} />}
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="outline"
                className="h-11 sm:h-9"
                disabled={!source || check.isPending}
                onClick={() => source && check.mutate(source)}
              >
                {check.isPending && <Loader2 className="animate-spin" aria-hidden />}
                Check leads
              </Button>
              <Button
                className="h-11 sm:h-9"
                disabled={!source || !preview || preview.eligible === 0 || enroll.isPending}
                onClick={() => source && enroll.mutate(source)}
              >
                {enroll.isPending && <Loader2 className="animate-spin" aria-hidden />}
                {preview ? `Enroll ${plural(preview.eligible, 'lead')}` : 'Enroll leads'}
              </Button>
            </div>
          </>
        )}
      </StepCard>
      <EnrolledLeads setup={setup} onChanged={refresh} queryKey={enrollmentsKey} />
      <LeadRefillSection setup={setup} onSaved={replace} onStale={() => void refresh()} />
    </>
  );
}

function EnrolledLeads({
  setup,
  onChanged,
  queryKey,
}: {
  setup: CampaignSetup;
  onChanged: () => Promise<void>;
  queryKey: readonly unknown[];
}) {
  const { base } = useWorkspace();
  const url = `${base}/campaigns/${setup.id}/enrollments`;
  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(
        `${url}?limit=50${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`,
        Page(CampaignEnrollmentItemSchema),
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`${url}/remove`, null, { method: 'POST', body: { enrollmentIds: [id] } }),
    onSuccess: async () => {
      toast.success('Lead removed from the campaign.');
      await onChanged();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const rows = query.data?.pages.flatMap((p) => p.data) ?? [];
  const canRemove = setup.editable.removeLeads;
  const columns: Column<CampaignEnrollmentItem>[] = [
    {
      key: 'name',
      header: 'Lead',
      mobile: 'title',
      cell: (r) => r.contact.fullName ?? r.contact.email ?? 'Unnamed',
    },
    {
      key: 'company',
      header: 'Company',
      mobile: 'subtitle',
      cell: (r) => (
        <span className="text-muted-foreground">
          {[r.contact.title, r.contact.companyName].filter(Boolean).join(' · ') || '—'}
        </span>
      ),
    },
    { key: 'email', header: 'Email', priority: 2, cell: (r) => r.contact.email ?? '—' },
    {
      key: 'tier',
      header: 'Tier',
      mobile: 'meta',
      cell: (r) => (r.lead.tier ? <Badge variant="outline">Tier {r.lead.tier}</Badge> : '—'),
    },
    {
      key: 'status',
      header: 'Status',
      mobile: 'meta',
      cell: (r) => <StatusBadge status={r.status} />,
    },
    ...(canRemove
      ? [
          {
            key: 'remove',
            header: 'Actions',
            align: 'right' as const,
            mobile: 'meta' as const,
            cell: (r: CampaignEnrollmentItem) =>
              r.status === 'PENDING' ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="min-h-11 sm:min-h-8"
                  disabled={remove.isPending}
                  aria-label={`Remove ${r.contact.fullName ?? r.contact.email ?? 'lead'}`}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    remove.mutate(r.id);
                  }}
                >
                  <Trash2 aria-hidden /> Remove
                </Button>
              ) : null,
          },
        ]
      : []),
  ];
  return (
    <section aria-labelledby="enrolled-title" className="space-y-3">
      <h2 id="enrolled-title" className="text-base font-semibold">
        Enrolled ({setup.enrollments.total})
      </h2>
      {query.isPending ? (
        <TableSkeleton rows={3} columns={4} />
      ) : query.isError ? (
        <ErrorPanel onRetry={() => void query.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Users}
          title="No leads enrolled yet"
          description="Pick a tier or a list above, check the leads, then enroll them."
        />
      ) : (
        <DataTable
          columns={columns}
          rows={rows}
          caption="Enrolled leads"
          footer={
            <LoadMore
              hasMore={Boolean(query.hasNextPage)}
              loading={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            />
          }
        />
      )}
    </section>
  );
}

// ------------------------------------------------------------------ 3 senders

function SendersStep({ auto }: { auto: Autosave }) {
  const { base, membership, user, href } = useWorkspace();
  const { setup, queue } = auto;
  const manageAll = useCan('mailboxes.manage_all');
  const mailboxes = useQuery({
    queryKey: ['ws', membership.workspace.id, 'mailboxes'],
    queryFn: () => api(`${base}/mailboxes`, MailboxListSchema),
  });
  const [chosen, setChosen] = useState(
    () => new Map(setup.mailboxes.map((m) => [m.inboxConnectionId, m.weight])),
  );
  const save = (next: Map<string, number>) => {
    setChosen(next);
    queue(
      {
        mailboxes: [...next].map(([inboxConnectionId, weight]) => ({ inboxConnectionId, weight })),
      },
      0,
    );
  };
  // Members only pick their own mailboxes (owner decision 2026-12-07); ones already on the
  // campaign stay visible.
  const visible = (mailboxes.data?.items ?? []).filter(
    (m) => manageAll || m.owner?.id === user.id || chosen.has(m.id),
  );
  const editable = setup.editable.config;
  return (
    <StepCard
      title="Senders"
      description="The mailboxes this campaign sends from. Leads are shared out by weight and daily capacity, and each lead keeps one sender."
    >
      {!manageAll && (
        <FormMessage>You can send from your own mailboxes. An Admin can add others.</FormMessage>
      )}
      {mailboxes.isPending ? (
        <TableSkeleton rows={2} columns={3} />
      ) : mailboxes.isError ? (
        <ErrorPanel onRetry={() => void mailboxes.refetch()} />
      ) : visible.length === 0 ? (
        <EmptyState
          icon={Users}
          title="No mailbox to send from"
          description="Connect a mailbox in Channels first."
          action={
            <Button asChild>
              <Link href={href('integrations')}>Open Channels</Link>
            </Button>
          }
        />
      ) : (
        <ul className="divide-y rounded-lg border">
          {visible.map((m) => {
            const on = chosen.has(m.id);
            const weight = chosen.get(m.id) ?? 1;
            const checkboxId = `sender-${m.id}`;
            return (
              <li
                key={m.id}
                className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <label htmlFor={checkboxId} className="flex min-h-11 min-w-0 items-center gap-3">
                  <Checkbox
                    id={checkboxId}
                    checked={on}
                    disabled={!editable}
                    onChange={(e) => {
                      const next = new Map(chosen);
                      if (e.target.checked) next.set(m.id, 1);
                      else next.delete(m.id);
                      save(next);
                    }}
                  />
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{m.emailAddress}</span>
                    <span className="block text-xs text-muted-foreground">
                      {m.effectiveDailyLimit}/day{m.rampingUp ? ' (warming up)' : ''}
                      {m.owner?.name ? ` · ${m.owner.name}` : ''}
                    </span>
                  </span>
                </label>
                <div className="flex items-center gap-3 pl-9 sm:pl-0">
                  {m.status !== 'CONNECTED' && <StatusBadge status={m.status} />}
                  {on && (
                    <Select
                      value={String(weight)}
                      disabled={!editable}
                      onValueChange={(v) => save(new Map(chosen).set(m.id, Number(v)))}
                    >
                      <SelectTrigger
                        aria-label={`Weight for ${m.emailAddress}`}
                        className="h-11 w-28 sm:h-9"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {Array.from({ length: MAX_MAILBOX_WEIGHT }, (_, i) => i + 1).map((w) => (
                          <SelectItem key={w} value={String(w)}>
                            Weight {w}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-sm" role="status">
        Combined capacity:{' '}
        <span className="font-semibold tabular">{setup.dailyCapacity} emails a day</span>
        {setup.dailyCap ? ` (campaign cap ${setup.dailyCap})` : ''}
      </p>
    </StepCard>
  );
}

// ------------------------------------------------------------------ 4 schedule

function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function ScheduleStep({ auto }: { auto: Autosave }) {
  const { setup, queue } = auto;
  const [sendWindow, setSendWindow] = useState(setup.sendWindow);
  const [windowError, setWindowError] = useState<string>();
  const [startAt, setStartAt] = useState(toLocalInput(setup.startAt));
  const [cap, setCap] = useState(setup.dailyCap ? String(setup.dailyCap) : '');
  const zones = useMemo(() => timeZones(), []);

  const saveWindow = (next: typeof sendWindow) => {
    setSendWindow(next);
    const parsed = SendWindowSchema.safeParse(next);
    if (!parsed.success) return setWindowError(parsed.error.issues[0]?.message);
    setWindowError(undefined);
    queue({ sendWindow: parsed.data });
  };
  return (
    <StepCard
      title="Schedule"
      description="When emails go out. Delays between steps count in the recipient's time zone."
    >
      <div className="space-y-2">
        <p className="text-sm font-medium" id="days-label">
          Sending days
        </p>
        <div className="flex flex-wrap gap-2" role="group" aria-labelledby="days-label">
          {DAYS.map((day) => {
            const on = sendWindow.days.includes(day.value);
            return (
              <button
                key={day.value}
                type="button"
                aria-pressed={on}
                className={toggleClass(on)}
                onClick={() =>
                  saveWindow({
                    ...sendWindow,
                    days: on
                      ? sendWindow.days.filter((d) => d !== day.value)
                      : [...sendWindow.days, day.value].sort((a, b) => a - b),
                  })
                }
              >
                {day.label}
              </button>
            );
          })}
        </div>
      </div>
      <div className="grid grid-cols-2 gap-4">
        <Field label="From">
          {(p) => (
            <Input
              {...p}
              type="time"
              step={900}
              value={sendWindow.start}
              onChange={(e) => saveWindow({ ...sendWindow, start: e.target.value })}
              className="h-11 sm:h-9"
            />
          )}
        </Field>
        <Field label="Until" error={windowError}>
          {(p) => (
            <Input
              {...p}
              type="time"
              step={900}
              value={sendWindow.end}
              onChange={(e) => saveWindow({ ...sendWindow, end: e.target.value })}
              className="h-11 sm:h-9"
            />
          )}
        </Field>
      </div>
      <div className="space-y-2">
        <p className="text-sm font-medium" id="tz-label">
          Time zone
        </p>
        <div className="flex flex-wrap gap-2" role="group" aria-labelledby="tz-label">
          <button
            type="button"
            aria-pressed={setup.timezoneMode === 'RECIPIENT'}
            className={toggleClass(setup.timezoneMode === 'RECIPIENT')}
            onClick={() => queue({ timezoneMode: 'RECIPIENT' }, 0)}
          >
            Each recipient&apos;s
          </button>
          <button
            type="button"
            aria-pressed={setup.timezoneMode === 'FIXED'}
            className={toggleClass(setup.timezoneMode === 'FIXED')}
            onClick={() =>
              queue(
                { timezoneMode: 'FIXED', timezone: setup.timezone ?? setup.workspaceTimezone },
                0,
              )
            }
          >
            One time zone
          </button>
        </div>
        <p className="text-xs text-muted-foreground">
          {setup.timezoneMode === 'RECIPIENT'
            ? `When a recipient's time zone is unknown, ${(setup.timezone ?? setup.workspaceTimezone).replaceAll('_', ' ')} is used.`
            : 'Every email follows this time zone.'}
        </p>
        {setup.timezoneMode === 'FIXED' && (
          <Select
            value={setup.timezone ?? setup.workspaceTimezone}
            onValueChange={(v) => queue({ timezone: v }, 0)}
          >
            <SelectTrigger aria-label="Campaign time zone" className="h-11 w-full sm:h-9 sm:w-80">
              <SelectValue />
            </SelectTrigger>
            <SelectContent className="max-h-72">
              {zones.map((z) => (
                <SelectItem key={z} value={z}>
                  {z.replaceAll('_', ' ')}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Start (optional)" hint="Leave empty to start as soon as it is launched.">
          {(p) => (
            <Input
              {...p}
              type="datetime-local"
              value={startAt}
              min={toLocalInput(new Date().toISOString())}
              onChange={(e) => {
                setStartAt(e.target.value);
                const d = e.target.value ? new Date(e.target.value) : null;
                if (!d) return queue({ startAt: null });
                if (!Number.isNaN(d.getTime()) && d.getTime() > Date.now())
                  queue({ startAt: d.toISOString() });
              }}
              className="h-11 sm:h-9"
            />
          )}
        </Field>
        <Field label="Daily cap (optional)" hint="At most this many emails a day for the campaign.">
          {(p) => (
            <Input
              {...p}
              type="number"
              inputMode="numeric"
              min={1}
              value={cap}
              onChange={(e) => {
                setCap(e.target.value);
                const n = Number(e.target.value);
                if (!e.target.value) queue({ dailyCap: null });
                else if (Number.isInteger(n) && n >= 1) queue({ dailyCap: n });
              }}
              className="h-11 sm:h-9"
            />
          )}
        </Field>
      </div>
      <label className="flex min-h-11 items-start gap-3" htmlFor="allow-catch-all">
        <Checkbox
          id="allow-catch-all"
          className="mt-0.5"
          checked={setup.allowCatchAll}
          onChange={(e) => queue({ allowCatchAll: e.target.checked }, 0)}
        />
        <span className="text-sm">
          <span className="font-medium">Include catch-all addresses</span>
          <span className="block text-muted-foreground">
            Their domain accepts every address, so delivery is less certain. Off by default.
          </span>
        </span>
      </label>
    </StepCard>
  );
}

// ------------------------------------------------------------------ 5 sequence

type DraftStep = CampaignStepInput & { key: string };

function toDraft(setup: CampaignSetup): DraftStep[] {
  return setup.steps.map((s) => ({
    key: s.id,
    id: s.id,
    type: 'EMAIL',
    intent: s.intent as StepIntent,
    delayDays: s.delayDays,
    businessDaysOnly: s.businessDaysOnly,
    threadMode: s.threadMode as ThreadMode,
    aiInstructions: s.aiInstructions,
    subjectTemplate: s.subjectTemplate,
    bodyTemplate: s.bodyTemplate,
  }));
}

/** The first step starts the sequence: no wait, a new thread (CAM-03). */
export function normalizeSequence(steps: DraftStep[]): DraftStep[] {
  return steps.map((s, i) => (i === 0 ? { ...s, delayDays: 0, threadMode: 'NEW_THREAD' } : s));
}

/** "Day 0, Day 3, …": cumulative waits from the first email. */
export function sequenceDays(steps: ReadonlyArray<{ delayDays: number }>): number[] {
  let total = 0;
  return steps.map((s, i) => (i === 0 ? 0 : (total += s.delayDays)));
}

let draftCounter = 0;
function newStep(): DraftStep {
  draftCounter += 1;
  return {
    key: `new-${draftCounter}`,
    type: 'EMAIL',
    intent: 'FOLLOW_UP',
    delayDays: 3,
    businessDaysOnly: true,
    threadMode: 'REPLY_IN_THREAD',
    aiInstructions: null,
    subjectTemplate: null,
    bodyTemplate: null,
  };
}

const blankToNull = (v: string | null | undefined) => (v?.trim() ? v.trim() : null);

/** The request shape of a draft step (blank instructions and templates are cleared). */
export function stepInput(s: DraftStep): CampaignStepInput {
  return {
    ...(s.id ? { id: s.id } : {}),
    type: 'EMAIL',
    intent: s.intent,
    delayDays: s.delayDays,
    businessDaysOnly: s.businessDaysOnly,
    threadMode: s.threadMode,
    aiInstructions: blankToNull(s.aiInstructions),
    subjectTemplate: blankToNull(s.subjectTemplate),
    bodyTemplate: blankToNull(s.bodyTemplate),
  };
}

const sameSteps = (a: DraftStep[], b: DraftStep[]) =>
  JSON.stringify(a.map(stepInput)) === JSON.stringify(b.map(stepInput));

export function SequenceStep({
  auto,
  onDirty,
}: {
  auto: Autosave;
  onDirty: (dirty: boolean) => void;
}) {
  const { base } = useWorkspace();
  const { setup, replace, flush, version } = auto;
  const [steps, setSteps] = useState(() => toDraft(setup));
  const saved = useMemo(() => toDraft(setup), [setup]);
  const dirty = !sameSteps(steps, saved);
  const editable = setup.editable.config;
  const manual = setup.autonomyLevel === 'L0';
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);

  const update = (next: DraftStep[]) => setSteps(normalizeSequence(next));
  const change = (i: number, patch: Partial<DraftStep>) =>
    update(steps.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const move = (i: number, by: -1 | 1) => {
    const next = [...steps];
    const [s] = next.splice(i, 1);
    next.splice(i + by, 0, s!);
    update(next);
  };

  const save = useMutation({
    mutationFn: async () => {
      await flush();
      const body = ReplaceSequenceRequestSchema.parse({
        steps: steps.map(stepInput),
      });
      return api(`${base}/campaigns/${setup.id}/steps`, CampaignSetupSchema, {
        method: 'PUT',
        body,
        headers: { 'if-match': `W/"${version.current}"` },
      });
    },
    onSuccess: (next) => {
      replace(next);
      setSteps(toDraft(next));
      toast.success('Sequence saved.');
    },
    onError: (e) => {
      if (isStale(e)) auto.markStale();
      toast.error(errorMessage(e));
    },
  });
  const days = sequenceDays(steps);
  return (
    <StepCard
      title="Sequence"
      description={
        manual
          ? 'The emails in order and the wait before each. You write a template per step; merge fields are filled in for each lead.'
          : 'The emails in order and the wait before each. The agent writes every email from your project docs.'
      }
      actions={
        manual ? (
          <ComingSoon
            phase={PHASE.campaigns}
            label="Suggest improvements"
            icon={Sparkles}
            size="sm"
            reason="Suggestions for manual templates come in a later release."
          />
        ) : undefined
      }
    >
      {manual && <MergeFieldHelp />}
      <p className="text-sm text-muted-foreground" aria-label="Timeline">
        {days.map((d, i) => `Step ${i + 1}: day ${d}`).join(' · ')}
        {steps.some((s) => s.businessDaysOnly) && ' (business days count Monday to Friday)'}
      </p>
      <ol className="space-y-3">
        {steps.map((s, i) => (
          <li key={s.key} className="space-y-3 rounded-lg border p-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">
                Step {i + 1} · {STEP_INTENT_LABELS[s.intent]}
              </h3>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-11 sm:size-8"
                  aria-label={`Move step ${i + 1} up`}
                  disabled={!editable || i === 0}
                  onClick={() => move(i, -1)}
                >
                  <ArrowUp aria-hidden />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-11 sm:size-8"
                  aria-label={`Move step ${i + 1} down`}
                  disabled={!editable || i === steps.length - 1}
                  onClick={() => move(i, 1)}
                >
                  <ArrowDown aria-hidden />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-11 sm:size-8"
                  aria-label={`Remove step ${i + 1}`}
                  disabled={!editable || steps.length === 1}
                  onClick={() => update(steps.filter((_, j) => j !== i))}
                >
                  <Trash2 aria-hidden />
                </Button>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Purpose">
                {(p) => (
                  <Select
                    value={s.intent}
                    disabled={!editable}
                    onValueChange={(v) => change(i, { intent: v as StepIntent })}
                  >
                    <SelectTrigger id={p.id} className="h-11 w-full sm:h-9">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {STEP_INTENTS.map((intent) => (
                        <SelectItem key={intent} value={intent}>
                          {STEP_INTENT_LABELS[intent]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </Field>
              <Field label="Wait (days)" hint={i === 0 ? 'Sent first.' : undefined}>
                {(p) => (
                  <Input
                    {...p}
                    type="number"
                    inputMode="numeric"
                    min={i === 0 ? 0 : 1}
                    max={MAX_STEP_DELAY_DAYS}
                    value={s.delayDays}
                    disabled={!editable || i === 0}
                    onChange={(e) => {
                      const n = Number(e.target.value);
                      if (Number.isInteger(n))
                        change(i, { delayDays: Math.max(0, Math.min(MAX_STEP_DELAY_DAYS, n)) });
                    }}
                    className="h-11 sm:h-9"
                  />
                )}
              </Field>
              <Field label="Thread">
                {(p) => (
                  <Select
                    value={s.threadMode}
                    disabled={!editable || i === 0}
                    onValueChange={(v) => change(i, { threadMode: v as ThreadMode })}
                  >
                    <SelectTrigger id={p.id} className="h-11 w-full sm:h-9">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="NEW_THREAD">New email</SelectItem>
                      <SelectItem value="REPLY_IN_THREAD">Reply in the same thread</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </Field>
            </div>
            {i > 0 && (
              <label className="flex min-h-11 items-center gap-3 text-sm" htmlFor={`bd-${s.key}`}>
                <Checkbox
                  id={`bd-${s.key}`}
                  checked={s.businessDaysOnly}
                  disabled={!editable}
                  onChange={(e) => change(i, { businessDaysOnly: e.target.checked })}
                />
                Count business days only
              </label>
            )}
            {manual ? (
              <>
                <Field
                  label="Subject template"
                  hint={
                    i > 0 && s.threadMode === 'REPLY_IN_THREAD'
                      ? 'Replies keep the first subject with "Re:".'
                      : undefined
                  }
                >
                  {(p) => (
                    <Input
                      {...p}
                      maxLength={MAX_TEMPLATE_SUBJECT}
                      value={s.subjectTemplate ?? ''}
                      disabled={!editable}
                      placeholder="Quick question, {{firstName}}"
                      onChange={(e) => change(i, { subjectTemplate: e.target.value })}
                      className="h-11 sm:h-9"
                    />
                  )}
                </Field>
                <Field label="Email template">
                  {(p) => (
                    <Textarea
                      {...p}
                      maxLength={MAX_TEMPLATE_BODY}
                      value={s.bodyTemplate ?? ''}
                      disabled={!editable}
                      placeholder={'Hi {{firstName}},\n\n…\n\n{{senderName}}'}
                      onChange={(e) => change(i, { bodyTemplate: e.target.value })}
                      className="min-h-32"
                    />
                  )}
                </Field>
                {(!s.subjectTemplate?.trim() || !s.bodyTemplate?.trim()) && (
                  <p className="flex items-center gap-2 text-xs text-warning-text">
                    <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
                    Add a subject and email text before launch.
                  </p>
                )}
              </>
            ) : (
              <Field label="Instructions for the agent (optional)">
                {(p) => (
                  <Textarea
                    {...p}
                    maxLength={MAX_STEP_INSTRUCTIONS}
                    value={s.aiInstructions ?? ''}
                    disabled={!editable}
                    placeholder="For example: mention a relevant case study."
                    onChange={(e) => change(i, { aiInstructions: e.target.value })}
                    className="min-h-16"
                  />
                )}
              </Field>
            )}
          </li>
        ))}
      </ol>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
        <Button
          variant="outline"
          className="h-11 sm:h-9"
          disabled={!editable || steps.length >= MAX_SEQUENCE_STEPS}
          onClick={() => update([...steps, newStep()])}
        >
          <Plus aria-hidden />
          {steps.length >= MAX_SEQUENCE_STEPS ? `At most ${MAX_SEQUENCE_STEPS} steps` : 'Add step'}
        </Button>
        <div className="flex gap-2">
          {dirty && (
            <Button
              variant="ghost"
              className="h-11 sm:h-9"
              onClick={() => setSteps(toDraft(setup))}
              disabled={save.isPending}
            >
              Discard
            </Button>
          )}
          <Button
            className="h-11 sm:h-9"
            disabled={!editable || !dirty || save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending && <Loader2 className="animate-spin" aria-hidden />}
            Save sequence
          </Button>
        </div>
      </div>
      {!editable && (
        <FormMessage>The sequence can no longer be changed in this campaign.</FormMessage>
      )}
    </StepCard>
  );
}

const MERGE_FIELD_LABELS: Record<MergeField, string> = {
  firstName: "the lead's first name",
  companyName: "the lead's company",
  title: "the lead's job title",
  industry: "the company's industry",
  senderName: "the sender's name",
  bookingLink: "the campaign's booking link, else the sender's own, else the workspace's",
};

/** Merge-field help for L0 templates (APR-02 AC1). */
function MergeFieldHelp() {
  return (
    <details className="rounded-md bg-muted/50 px-3 py-2 text-sm">
      <summary className="min-h-11 cursor-pointer content-center font-medium sm:min-h-0">
        Merge fields
      </summary>
      <ul className="mt-2 space-y-1 text-muted-foreground">
        {MERGE_FIELDS.map((f) => (
          <li key={f}>
            <code className="rounded bg-background px-1 text-foreground">{`{{${f}}}`}</code>{' '}
            {MERGE_FIELD_LABELS[f]}
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-muted-foreground">
        Any other {'{{…}}'} stays in the email and blocks approval until it is fixed. Templates use
        no credits.
      </p>
    </details>
  );
}

// ------------------------------------------------------------------ 6 review

/** Setup gaps the wizard can point at (the server's launch checks are authoritative, APR-03). */
export function campaignBlockers(setup: CampaignSetup): Array<{ text: string; step: WizardStep }> {
  const out: Array<{ text: string; step: WizardStep }> = [];
  if (setup.icp.status !== 'ACTIVE')
    out.push({ text: 'The ICP is no longer active.', step: 'basics' });
  if (setup.enrollments.total === 0) out.push({ text: 'Enroll at least one lead.', step: 'leads' });
  if (setup.mailboxes.length === 0) out.push({ text: 'Add a sender mailbox.', step: 'senders' });
  else if (!setup.mailboxes.some((m) => m.status === 'CONNECTED'))
    out.push({ text: 'None of the sender mailboxes is connected.', step: 'senders' });
  if (setup.steps.length === 0) out.push({ text: 'Add at least one step.', step: 'sequence' });
  return out;
}

function ReviewStep({ auto, onSelect }: { auto: Autosave; onSelect: (s: WizardStep) => void }) {
  const { base, href } = useWorkspace();
  const router = useRouter();
  const { setup, flush, version } = auto;
  const [archiving, setArchiving] = useState(false);
  // The launch checklist covers leads, senders and the sequence; only the ICP is checked here.
  const blockers = campaignBlockers(setup).filter((b) => b.step === 'basics');
  const days = DAYS.filter((d) => setup.sendWindow.days.includes(d.value))
    .map((d) => d.label)
    .join(', ');
  const archive = useMutation({
    mutationFn: async () => {
      await flush();
      return api(`${base}/campaigns/${setup.id}/archive`, CampaignSetupSchema, {
        method: 'POST',
        headers: { 'if-match': `W/"${version.current}"` },
      });
    },
    onSuccess: () => {
      toast.success('Campaign archived.');
      router.push(href('campaigns'));
    },
    onError: (e) => {
      if (isStale(e)) auto.markStale();
      toast.error(errorMessage(e));
    },
  });
  return (
    <StepCard
      title="Review"
      description="Check the setup, write and approve the first emails, then launch."
    >
      <DetailList
        items={[
          { label: 'Business', value: setup.businessProfile.name },
          { label: 'ICP', value: setup.icp.name },
          { label: 'Offering', value: setup.offering?.name ?? 'All offerings' },
          {
            label: 'Autonomy',
            value: `${setup.autonomyLevel} · ${AUTONOMY_LABELS[setup.autonomyLevel]}`,
          },
          { label: 'Leads', value: plural(setup.enrollments.total, 'lead') },
          {
            label: 'Senders',
            value: setup.mailboxes.length
              ? `${setup.mailboxes.map((m) => m.emailAddress).join(', ')} · ${setup.dailyCapacity}/day`
              : null,
          },
          {
            label: 'Schedule',
            value: `${days}, ${setup.sendWindow.start}–${setup.sendWindow.end} ${
              setup.timezoneMode === 'RECIPIENT'
                ? "in each recipient's time zone"
                : (setup.timezone ?? setup.workspaceTimezone)
            }${setup.startAt ? `, from ${formatDateTime(setup.startAt)}` : ''}`,
          },
          {
            label: 'Sequence',
            value: setup.steps.map((s) => STEP_INTENT_LABELS[s.intent as StepIntent]).join(' → '),
          },
        ]}
      />
      {blockers.length > 0 && (
        <div className="space-y-2 rounded-lg border border-warning/40 bg-warning/5 p-3">
          <p className="text-sm font-medium">Before launch</p>
          <ul className="space-y-1">
            {blockers.map((b) => (
              <li key={b.text}>
                <button
                  type="button"
                  className="inline-flex min-h-11 items-center gap-2 text-left text-sm underline-offset-4 hover:underline sm:min-h-0"
                  onClick={() => onSelect(b.step)}
                >
                  <AlertTriangle className="size-4 shrink-0 text-warning" aria-hidden />
                  {b.text}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <LaunchPanel host={auto} onSelect={onSelect} />
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-between">
        {(setup.status === 'DRAFT' || setup.status === 'COMPLETED') && (
          <Button
            variant="outline"
            className="h-11 text-destructive-text sm:h-9"
            onClick={() => setArchiving(true)}
          >
            Archive
          </Button>
        )}
      </div>
      <ConfirmDialog
        open={archiving}
        onOpenChange={setArchiving}
        title="Archive this campaign?"
        consequence="It stops for good and its waiting leads are freed for other campaigns."
        confirmLabel="Archive"
        pending={archive.isPending}
        onConfirm={() => archive.mutate()}
      />
    </StepCard>
  );
}

/** Shown on the campaign detail page: editable campaigns open the wizard. */
export function EditCampaignLink({ campaignId, status }: { campaignId: string; status: string }) {
  const { href } = useWorkspace();
  const canEdit = useCan('campaigns.edit');
  if (!canEdit || status === 'COMPLETED' || status === 'ARCHIVED') return null;
  return (
    <Button asChild variant="outline" className="h-11 sm:h-9">
      <Link href={href(`campaigns/${campaignId}/edit`)}>Edit</Link>
    </Button>
  );
}
