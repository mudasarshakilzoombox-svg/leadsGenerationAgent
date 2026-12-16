'use client';

// PRD WS-08 (P1.4, ADR-0043): the guided first run. Website → review the profile → review the
// proposed ICPs → activate one, with a one-time milestone at the end. The step comes from the
// server on every load (derived from the records), so leaving and coming back resumes.
import {
  BusinessProfileDetailSchema,
  EMPLOYEE_RANGES,
  type IcpDetail,
  IcpDetailSchema,
  type OnboardingState,
  OnboardingStateSchema,
  ProfileIcpsSchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent } from '@lga/ui/components/card';
import { cn } from '@lga/ui/lib/utils';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Loader2,
  MailCheck,
  Pencil,
  Sparkles,
  Target,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { FormMessage } from '@/components/forms';
import { Milestones } from '@/components/milestone';
import { CardSkeleton, EmptyState, ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { CreateProfileForm, ProfileAnalysisPanel } from './business-profiles';
import {
  countryName,
  GenerateIcpsDialog,
  generationPoll,
  IcpGenerationProgress,
  isGenerating,
} from './icps';

export const SETUP_STEPS = ['Add your website', 'Review your business', 'Review ICPs', 'Activate'];

/** Index of the visible step (0–3), or 4 when everything is done. */
export function visibleStep(step: OnboardingState['step'], chosen: boolean): number {
  switch (step) {
    case 'verify_email':
    case 'website':
      return 0;
    case 'analysis':
    case 'review':
      return 1;
    case 'icps':
      return chosen ? 3 : 2;
    case 'done':
      return 4;
  }
}

export function OnboardingView({
  initial,
  profileParam,
}: {
  initial: OnboardingState;
  profileParam?: string;
}) {
  const { base, href, membership } = useWorkspace();
  const router = useRouter();
  const queryClient = useQueryClient();
  const canEditBusiness = useCan('business.edit');
  const canEditIcp = useCan('icp.edit');
  const canEdit = canEditBusiness && canEditIcp;
  const key = ['ws', membership.workspace.id, 'onboarding', profileParam ?? 'latest'];
  const query = useQuery({
    queryKey: key,
    queryFn: () =>
      api(
        `${base}/onboarding${profileParam ? `?profile=${profileParam}` : ''}`,
        OnboardingStateSchema,
      ),
    initialData: initial,
    staleTime: 5_000,
  });
  const state = query.data;
  const [chosen, setChosen] = useState<string | null>(null);
  const refresh = () => void queryClient.invalidateQueries({ queryKey: key });
  const current = visibleStep(state.step, Boolean(chosen));

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
          {state.step === 'done' ? 'Your agent is set up' : 'Set up your agent'}
        </h1>
        <p className="text-sm text-muted-foreground">
          {state.step === 'done'
            ? 'It knows what you sell and who buys it.'
            : 'Four short steps: tell the agent what you sell, then who you sell to. About 5 minutes.'}
        </p>
      </header>

      <Stepper current={current} />

      {!canEdit && state.step !== 'done' && (
        <FormMessage tone="info">
          You can follow the setup here. An Owner, Admin or Member finishes it.
        </FormMessage>
      )}

      {state.step === 'verify_email' && <VerifyEmailStep onChecked={refresh} />}

      {state.step === 'website' && (
        <section aria-labelledby="step-title" className="space-y-4">
          <StepTitle
            title="Add your website"
            text="We read up to 25 pages of your site, then describe what you sell and who buys it. You review everything before it is used."
          />
          <CreateProfileForm
            defaults={{ name: state.suggestedName, websiteUrl: state.suggestedWebsiteUrl ?? '' }}
            onCreated={(profileId) => {
              // The new URL renders this business's state; refresh updates the shared layout
              // (project switcher), which a navigation alone keeps.
              router.replace(href(`onboarding?profile=${profileId}`));
              router.refresh();
            }}
          />
        </section>
      )}

      {(state.step === 'analysis' || state.step === 'review') && state.profileId && (
        <section aria-labelledby="step-title" className="space-y-4">
          <StepTitle
            title="Review your business"
            text="This is what the agent learned from your website. It uses it to write outreach and to propose who to sell to."
          />
          <ProfileStep
            profileId={state.profileId}
            onConfirmed={() => {
              toast.success('Proposing ICPs for your business');
              refresh();
            }}
          />
        </section>
      )}

      {state.step === 'icps' &&
        state.profileId &&
        (chosen ? (
          <ActivateStep
            icpId={chosen}
            onBack={() => setChosen(null)}
            onActivated={() => {
              setChosen(null);
              refresh();
              router.refresh();
            }}
          />
        ) : (
          <IcpsStep profileId={state.profileId} onChoose={setChosen} />
        ))}

      {state.step === 'done' && <DoneStep state={state} />}
    </div>
  );
}

// ------------------------------------------------------------------ stepper

function Stepper({ current }: { current: number }) {
  const label = SETUP_STEPS[Math.min(current, SETUP_STEPS.length - 1)];
  return (
    <nav aria-label="Setup progress" className="space-y-2">
      <p className="text-sm font-medium sm:hidden">
        {current >= SETUP_STEPS.length
          ? 'All steps done'
          : `Step ${current + 1} of ${SETUP_STEPS.length}: ${label}`}
      </p>
      <ol className="grid grid-cols-4 gap-2">
        {SETUP_STEPS.map((step, i) => {
          const done = i < current;
          const active = i === current;
          return (
            <li key={step} aria-current={active ? 'step' : undefined} className="min-w-0">
              <span
                className={cn(
                  'block h-1.5 rounded-full',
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
                <span className="truncate">{step}</span>
              </span>
              <span className="sr-only">
                {`${step}: ${done ? 'done' : active ? 'current step' : 'to do'}`}
              </span>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

function StepTitle({ title, text }: { title: string; text: string }) {
  return (
    <div className="space-y-1">
      <h2 id="step-title" className="text-lg font-semibold">
        {title}
      </h2>
      <p className="text-sm text-muted-foreground">{text}</p>
    </div>
  );
}

// ------------------------------------------------------------------ 0. verify email

function VerifyEmailStep({ onChecked }: { onChecked: () => void }) {
  const { user } = useWorkspace();
  const [sending, setSending] = useState<'idle' | 'sending' | 'sent'>('idle');
  const resend = async () => {
    setSending('sending');
    try {
      await api('/auth/verify-email/resend', null, {
        method: 'POST',
        body: { email: user.email },
      });
      setSending('sent');
    } catch (error) {
      setSending('idle');
      toast.error(errorMessage(error));
    }
  };
  return (
    <section aria-labelledby="step-title" className="space-y-4">
      <EmptyState
        icon={MailCheck}
        title="Confirm your email first"
        description={`We sent a link to ${user.email}. Confirming it lets the agent read your website and protects your account.`}
        action={
          <Button
            variant="outline"
            className="min-h-11 sm:min-h-9"
            onClick={() => void resend()}
            disabled={sending !== 'idle'}
          >
            {sending === 'sending' && <Loader2 className="animate-spin" aria-hidden />}
            {sending === 'sent' ? 'Sent again' : 'Send the link again'}
          </Button>
        }
        secondary={
          <Button className="min-h-11 sm:min-h-9" onClick={onChecked}>
            I have confirmed it
          </Button>
        }
      />
      <h2 id="step-title" className="sr-only">
        Confirm your email
      </h2>
    </section>
  );
}

// ------------------------------------------------------------------ 2. review the profile

function ProfileStep({ profileId, onConfirmed }: { profileId: string; onConfirmed: () => void }) {
  const { base, membership } = useWorkspace();
  // Same key as the profile page, so both share one cached copy.
  const query = useQuery({
    queryKey: ['ws', membership.workspace.id, 'business-profile', profileId],
    queryFn: () => api(`${base}/business-profiles/${profileId}`, BusinessProfileDetailSchema),
  });
  if (query.isError) return <ErrorPanel onRetry={() => void query.refetch()} />;
  if (!query.data) return <CardSkeleton className="h-64" />;
  return (
    <ProfileAnalysisPanel
      initial={query.data}
      onChange={(p) => {
        if (p.status === 'READY') onConfirmed();
      }}
    />
  );
}

// ------------------------------------------------------------------ 3. review ICPs

function IcpsStep({ profileId, onChoose }: { profileId: string; onChoose: (id: string) => void }) {
  const { base, membership } = useWorkspace();
  const canEdit = useCan('icp.edit');
  const queryClient = useQueryClient();
  // Same key as Project docs, so both share one cached copy.
  const key = ['ws', membership.workspace.id, 'profile-icps', profileId];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api(`${base}/business-profiles/${profileId}/icps`, ProfileIcpsSchema),
    refetchInterval: (q) => generationPoll(q.state.data?.latestGeneration),
  });
  const [selected, setSelected] = useState<string | null>(null);
  const [hintsOpen, setHintsOpen] = useState(false);
  const data = query.data;
  const generation = data?.latestGeneration ?? null;
  const generating = isGenerating(generation);
  const proposals = (data?.data ?? []).filter((l) => l.latest.status !== 'ARCHIVED');

  return (
    <section aria-labelledby="step-title" className="space-y-4">
      <StepTitle
        title="Review your ideal customer profiles"
        text="The agent proposed who to sell to. Pick the one to start with; you can edit it before activating, and add more later."
      />
      {query.isError ? (
        <ErrorPanel onRetry={() => void query.refetch()} />
      ) : !data ? (
        <CardSkeleton className="h-40" />
      ) : (
        <>
          {generating && generation && <IcpGenerationProgress generation={generation} />}
          {generation?.status === 'FAILED' && (
            <ErrorPanel
              title="ICPs could not be generated"
              message={`${generation.errorMessage ?? 'Try again in a moment.'} No credits were used.`}
              {...(canEdit ? { onRetry: () => setHintsOpen(true) } : {})}
            />
          )}
          {proposals.length === 0 && !generating && generation?.status !== 'FAILED' && (
            <EmptyState
              icon={Target}
              title="No ICPs yet"
              description="Generate ideal customer profiles from your confirmed business."
              action={
                canEdit ? (
                  <Button className="min-h-11 sm:min-h-9" onClick={() => setHintsOpen(true)}>
                    <Sparkles aria-hidden /> Generate ICPs
                  </Button>
                ) : undefined
              }
            />
          )}
          {proposals.length > 0 && (
            <fieldset className="space-y-3">
              <legend className="sr-only">Choose an ICP to start with</legend>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {proposals.map((l) => {
                  const id = l.latest.id;
                  const checked = selected === id;
                  return (
                    <label
                      key={l.lineageId}
                      className={cn(
                        'flex min-h-11 cursor-pointer gap-3 rounded-xl border bg-card p-4 transition-colors hover:border-brand/60 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring',
                        checked && 'border-brand bg-brand-soft/40',
                        !canEdit && 'cursor-default',
                      )}
                    >
                      <input
                        type="radio"
                        name="icp"
                        value={id}
                        checked={checked}
                        disabled={!canEdit}
                        onChange={() => setSelected(id)}
                        className="mt-1 size-4 shrink-0 accent-[var(--brand)]"
                      />
                      <span className="min-w-0 space-y-1">
                        <span className="block font-medium break-words">{l.latest.name}</span>
                        {(l.industries.length > 0 || l.countries.length > 0) && (
                          <span className="block text-sm break-words text-muted-foreground">
                            {[
                              ...l.industries.slice(0, 3),
                              ...l.countries.slice(0, 3).map(countryName),
                            ].join(' · ')}
                          </span>
                        )}
                        <span className="block text-xs text-muted-foreground">
                          {l.personas} buyer persona{l.personas === 1 ? '' : 's'}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          )}
          {canEdit && (proposals.length > 0 || generating) && (
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              {!generating && (
                <Button
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  onClick={() => setHintsOpen(true)}
                >
                  <Sparkles aria-hidden /> Generate different ICPs
                </Button>
              )}
              <Button
                className="min-h-11 sm:min-h-9"
                disabled={!selected}
                title={selected ? undefined : 'Choose an ICP first'}
                onClick={() => selected && onChoose(selected)}
              >
                Continue <ArrowRight aria-hidden />
              </Button>
            </div>
          )}
          <GenerateIcpsDialog
            open={hintsOpen}
            onOpenChange={setHintsOpen}
            profileId={profileId}
            cost={data.nextGeneration}
            onStarted={() => void queryClient.invalidateQueries({ queryKey: key })}
          />
        </>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ 4. activate

const sizeLabel = (ranges: string[]) => {
  if (ranges.length === 0) return null;
  const ordered = EMPLOYEE_RANGES.filter((r) => ranges.includes(r));
  return `${ordered.join(', ')} employees`;
};

function ActivateStep({
  icpId,
  onBack,
  onActivated,
}: {
  icpId: string;
  onBack: () => void;
  onActivated: () => void;
}) {
  const { base, href } = useWorkspace();
  const canEdit = useCan('icp.edit');
  const [busy, setBusy] = useState(false);
  const query = useQuery({
    queryKey: ['icp', icpId],
    queryFn: () => api(`${base}/icps/${icpId}`, IcpDetailSchema),
  });
  const activate = async (icp: IcpDetail) => {
    setBusy(true);
    try {
      await api(`${base}/icps/${icp.id}/activate`, IcpDetailSchema, {
        method: 'POST',
        headers: { 'If-Match': `W/"${icp.rowVersion}"` },
      });
      toast.success(`${icp.name} is now active`);
      onActivated();
    } catch (error) {
      toast.error(errorMessage(error));
      void query.refetch();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="step-title" className="space-y-4">
      <StepTitle
        title="Activate your ICP"
        text="Activating tells the agent who to look for. You can edit it or switch to another ICP at any time."
      />
      {query.isError ? (
        <ErrorPanel onRetry={() => void query.refetch()} />
      ) : !query.data ? (
        <CardSkeleton className="h-64" />
      ) : (
        <>
          <IcpSummary icp={query.data} />
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
            <Button variant="ghost" className="min-h-11 sm:min-h-9" onClick={onBack}>
              <ArrowLeft aria-hidden /> Choose another
            </Button>
            <div className="flex flex-col-reverse gap-2 sm:ml-auto sm:flex-row">
              <Button variant="outline" className="min-h-11 sm:min-h-9" asChild>
                <Link href={href(`icps/${query.data.id}?from=onboarding`)}>
                  <Pencil aria-hidden /> Edit details
                </Link>
              </Button>
              {canEdit && (
                <Button
                  className="min-h-11 sm:min-h-9"
                  disabled={busy}
                  onClick={() => void activate(query.data)}
                >
                  {busy ? (
                    <Loader2 className="animate-spin" aria-hidden />
                  ) : (
                    <CheckCircle2 aria-hidden />
                  )}
                  {busy ? 'Activating…' : 'Activate this ICP'}
                </Button>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}

function IcpSummary({ icp }: { icp: IcpDetail }) {
  const f = icp.firmographics;
  const rows: Array<[string, string | null]> = [
    ['Industries', f.industries.join(', ') || null],
    ['Company size', sizeLabel(f.employeeRanges)],
    ['Countries', f.countries.map(countryName).join(', ') || null],
    ['Pain points', icp.painPoints.join('; ') || null],
  ];
  return (
    <Card className="py-5">
      <CardContent className="space-y-4 px-5">
        <div className="space-y-1">
          <h3 className="text-base font-semibold break-words">{icp.name}</h3>
          {icp.rationale && <p className="text-sm text-muted-foreground">{icp.rationale}</p>}
        </div>
        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {rows
            .filter(([, v]) => v)
            .map(([label, value]) => (
              <div key={label} className="min-w-0">
                <dt className="text-xs font-medium text-muted-foreground uppercase">{label}</dt>
                <dd className="text-sm break-words">{value}</dd>
              </div>
            ))}
        </dl>
        {icp.personas.length > 0 && (
          <div className="space-y-2">
            <h4 className="text-xs font-medium text-muted-foreground uppercase">Buyer personas</h4>
            <ul className="space-y-1.5">
              {icp.personas.map((p) => (
                <li key={p.id} className="text-sm break-words">
                  <span className="font-medium">{p.name}</span>
                  <span className="text-muted-foreground"> · {p.titleKeywords.join(', ')}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ------------------------------------------------------------------ done

function DoneStep({ state }: { state: OnboardingState }) {
  const { href } = useWorkspace();
  return (
    <section aria-label="Setup complete" className="space-y-4">
      {state.milestones.length > 0 ? (
        <Milestones items={state.milestones} />
      ) : (
        <FormMessage tone="success">Your ICP is active.</FormMessage>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <NextLink
          href={href('icp')}
          title="Project docs"
          text="Your business, offers and ICPs in one place."
        />
        {state.activeIcpId && (
          <NextLink
            href={href(`icps/${state.activeIcpId}`)}
            title="Fine-tune your ICP"
            text="Edit industries, sizes, countries and personas."
          />
        )}
        <NextLink
          href={href('campaigns/new')}
          title="Start your first campaign"
          text="Quick start finds leads and drafts emails for you to review."
        />
      </div>
    </section>
  );
}

function NextLink({ href, title, text }: { href: string; title: string; text: string }) {
  return (
    <Link
      href={href}
      className="group flex min-h-11 flex-col gap-1 rounded-xl border bg-card p-4 transition-transform hover:-translate-y-0.5 hover:border-brand/60"
    >
      <span className="flex items-center justify-between gap-2 font-medium">
        {title}
        <ArrowRight
          className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5"
          aria-hidden
        />
      </span>
      <span className="text-sm text-muted-foreground">{text}</span>
    </Link>
  );
}
