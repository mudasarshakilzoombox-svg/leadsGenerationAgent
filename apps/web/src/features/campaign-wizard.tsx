'use client';

// Campaign wizard (PRD CAM-01, CAM-02, CAM-03, CAM-06, CAM-07; ADR-0057). New campaigns start
// on Basics; once created, every step autosaves (800 ms debounce, If-Match on the campaign's row
// version). A concurrent change shows a reload prompt instead of overwriting. Review hosts the
// launch panel (drafts, launch checks, Launch or Submit for approval: P3.3, ADR-0058).
import { StepLoading } from '@/components/lazy-dialog';
import dynamic from 'next/dynamic';
import { AUTONOMY_LABELS, type CampaignAutonomyLevel, type CampaignSetup } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { AlertTriangle, CheckCircle2, CircleAlert, Loader2, RefreshCw } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { PageHeader, StatusBadge } from '@/components/data';
import { Field, FormMessage } from '@/components/forms';
import { PermissionPanel } from '@/components/states';
import { useUnsavedGuard } from '@/lib/use-unsaved-guard';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { DesktopHint, BasicsFields } from './campaign-basics';
import { WIZARD_STEPS, WizardStep, WizardStepper } from './wizard-stepper';
import { SaveState, useCampaignAutosave, Autosave, StepCard } from './wizard-common';

const ReviewStep = dynamic(() => import('./review-step').then((m) => m.ReviewStep), {
  loading: StepLoading,
});
const SequenceStep = dynamic(() => import('./sequence-step').then((m) => m.SequenceStep), {
  loading: StepLoading,
});
const ScheduleStep = dynamic(() => import('./schedule-step').then((m) => m.ScheduleStep), {
  loading: StepLoading,
});
const SendersStep = dynamic(() => import('./senders-step').then((m) => m.SendersStep), {
  loading: StepLoading,
});
const LeadsStep = dynamic(() => import('./leads-step').then((m) => m.LeadsStep), {
  loading: StepLoading,
});

function stepIndex(key: string | null): number {
  const i = WIZARD_STEPS.findIndex((s) => s.key === key);
  return i < 0 ? 0 : i;
}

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
      <span role="alert" className="inline-flex items-center gap-1.5 text-sm text-destructive-text">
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
      <div className="sticky bottom-[calc(4rem+env(safe-area-inset-bottom))] z-20 -mx-4 flex justify-between gap-3 border-t bg-background px-4 py-2 sm:static sm:mx-0 sm:border-0 sm:bg-transparent sm:p-0">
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
