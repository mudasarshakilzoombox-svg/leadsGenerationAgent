'use client';

// PRD WS-08 (P1.4, ADR-0043): the guided first run. Website → review the profile → review the
// proposed ICPs → activate one, with a one-time milestone at the end. The step comes from the
// server on every load (derived from the records), so leaving and coming back resumes.
import { StepLoading } from '@/components/lazy-dialog';
import dynamic from 'next/dynamic';
import { type OnboardingState, OnboardingStateSchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { cn } from '@lga/ui/lib/utils';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Loader2, MailCheck } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { FormMessage } from '@/components/forms';
import { EmptyState } from '@/components/states';
import { CreateProfileForm } from './create-profile';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { StepTitle } from './onboarding-title';

const DoneStep = dynamic(() => import('./onboarding-done').then((m) => m.DoneStep), {
  loading: StepLoading,
});
const ActivateStep = dynamic(() => import('./onboarding-activate').then((m) => m.ActivateStep), {
  loading: StepLoading,
});
const IcpsStep = dynamic(() => import('./onboarding-icps').then((m) => m.IcpsStep), {
  loading: StepLoading,
});
const ProfileStep = dynamic(() => import('./onboarding-profile').then((m) => m.ProfileStep), {
  loading: StepLoading,
});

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
