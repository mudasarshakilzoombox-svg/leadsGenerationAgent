'use client';

// Campaign wizard (PRD CAM-01, CAM-02, CAM-03, CAM-06, CAM-07; ADR-0057). New campaigns start
// on Basics; once created, every step autosaves (800 ms debounce, If-Match on the campaign's row
// version). A concurrent change shows a reload prompt instead of overwriting. Review hosts the
// launch panel (drafts, launch checks, Launch or Submit for approval: P3.3, ADR-0058).
import { useLocalDates } from '@/components/local-time';
import {
  AUTONOMY_LABELS,
  type CampaignSetup,
  CampaignSetupSchema,
  STEP_INTENT_LABELS,
  type StepIntent,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { useMutation } from '@tanstack/react-query';
import { AlertTriangle } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { DetailList } from '@/components/data';
import { ConfirmDialog } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';

import { useWorkspace } from '@/lib/workspace-context';
import { LaunchPanel } from './campaign-launch';
import { WizardStep } from './wizard-stepper';
import { Autosave, DAYS, isStale, StepCard, plural } from './wizard-common';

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

export function ReviewStep({
  auto,
  onSelect,
}: {
  auto: Autosave;
  onSelect: (s: WizardStep) => void;
}) {
  const { localDateTime } = useLocalDates();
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
            }${setup.startAt ? `, from ${localDateTime(setup.startAt)}` : ''}`,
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
                  className="inline-flex min-h-11 items-center gap-2 text-left text-sm underline-offset-4 hover:underline sm:min-h-6"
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
