'use client';

// Lead refill (PRD CAM-14, ADR-0064): a running campaign's leads are refilled within a monthly
// credit cap. Shared by the campaign page and the wizard's Leads step (If-Match on the campaign).
import {
  type CampaignSetup,
  CampaignSetupSchema,
  LEAD_REFILL_DEFAULT_CAP,
  LEAD_REFILL_MAX_CAP,
  LEAD_REFILL_MIN_CAP,
  LEAD_REFILL_STOP_LABELS,
  LEAD_RUN_FAILURE_LABELS,
  LEAD_RUN_TIERS,
  type LeadRunTier,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Checkbox } from '@lga/ui/components/checkbox';
import { Input } from '@lga/ui/components/input';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';
import { Field, FormMessage, SubmitButton } from '@/components/forms';
import { ErrorPanel, TableSkeleton } from '@/components/states';
import { api } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatDateTime } from '@/lib/format';
import { useCan, useWorkspace } from '@/lib/workspace-context';

const TIER_LABELS: Record<LeadRunTier, string> = {
  A: 'Tier A',
  B: 'Tier B',
  C: 'Tier C',
  D: 'Tier D',
  UNSCORED: 'Not scored',
};

// ------------------------------------------------------------------ tiers

export function TierPicker({
  value,
  onChange,
  disabled,
  legend,
}: {
  value: LeadRunTier[];
  onChange: (next: LeadRunTier[]) => void;
  disabled?: boolean;
  legend: string;
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">{legend}</legend>
      <div className="flex flex-wrap gap-x-5 gap-y-1">
        {LEAD_RUN_TIERS.map((t) => {
          const id = `tier-${legend.replace(/\W+/g, '-')}-${t}`;
          const on = value.includes(t);
          return (
            <label key={t} htmlFor={id} className="flex min-h-11 items-center gap-2 text-sm">
              <Checkbox
                id={id}
                checked={on}
                disabled={disabled || (on && value.length === 1)}
                onChange={(e) =>
                  onChange(e.target.checked ? [...value, t] : value.filter((x) => x !== t))
                }
              />
              {TIER_LABELS[t]}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

// ------------------------------------------------------------------ lead refill

/** CAM-14: the campaign's lead refill switch, monthly cap and tiers (If-Match on the campaign). */
export function LeadRefillCard({ campaignId }: { campaignId: string }) {
  const { base, membership } = useWorkspace();
  const qc = useQueryClient();
  const canEdit = useCan('campaigns.edit');
  const canDiscover = useCan('prospects.discover');
  const canGenerate = useCan('drafts.generate');
  const canRun = canDiscover && canGenerate;
  const key = ['ws', membership.workspace.id, 'campaign', campaignId, 'setup'];
  const setup = useQuery({
    queryKey: key,
    queryFn: () => api(`${base}/campaigns/${campaignId}/setup`, CampaignSetupSchema),
  });
  if (setup.isPending) return <TableSkeleton rows={2} columns={2} />;
  if (setup.isError) return <ErrorPanel onRetry={() => void setup.refetch()} />;
  const refill = setup.data.leadRefill;
  if (!refill) return null;
  return (
    <LeadRefillEditor
      key={`${setup.data.rowVersion}`}
      setup={setup.data}
      canEdit={canEdit && canRun}
      onSaved={(next) => qc.setQueryData(key, next)}
      onStale={() => void qc.invalidateQueries({ queryKey: key })}
    />
  );
}

/** The refill card for a setup the caller already holds (the wizard's autosave). */
export function LeadRefillSection({
  setup,
  onSaved,
  onStale,
}: {
  setup: CampaignSetup;
  onSaved: (next: CampaignSetup) => void;
  onStale: () => void;
}) {
  const canEdit = useCan('campaigns.edit');
  const canDiscover = useCan('prospects.discover');
  const canGenerate = useCan('drafts.generate');
  if (!setup.leadRefill) return null;
  return (
    <LeadRefillEditor
      key={`${setup.rowVersion}`}
      setup={setup}
      canEdit={canEdit && canDiscover && canGenerate}
      onSaved={onSaved}
      onStale={onStale}
    />
  );
}

export function LeadRefillEditor({
  setup,
  canEdit,
  onSaved,
  onStale,
}: {
  setup: CampaignSetup;
  canEdit: boolean;
  onSaved: (next: CampaignSetup) => void;
  onStale: () => void;
}) {
  const { base } = useWorkspace();
  const refill = setup.leadRefill!;
  const [enabled, setEnabled] = useState(refill.enabled && !refill.stoppedReason);
  const [cap, setCap] = useState(String(refill.monthlyCreditCap));
  const [tiers, setTiers] = useState<LeadRunTier[]>(refill.tiers);
  const [capError, setCapError] = useState<string>();
  const editable = setup.editable.settings;

  const save = useMutation({
    mutationFn: (body: { enabled: boolean; monthlyCreditCap: number; tiers: LeadRunTier[] }) =>
      api(`${base}/campaigns/${setup.id}/lead-refill`, CampaignSetupSchema, {
        method: 'PUT',
        body,
        headers: { 'if-match': `W/"${setup.rowVersion}"` },
      }),
    onSuccess: (next) => {
      onSaved(next);
      toast.success(next.leadRefill?.enabled ? 'Lead refill saved.' : 'Lead refill turned off.');
    },
    onError: (e) => {
      if (e instanceof ApiError && e.code === 'PRECONDITION_FAILED') {
        toast.error('This campaign changed. The latest settings are loaded.');
        onStale();
        return;
      }
      const field =
        e instanceof ApiError ? e.fieldErrors.find((f) => f.pointer === '/monthlyCreditCap') : null;
      if (field) setCapError(field.message);
      else toast.error(errorMessage(e));
    },
  });

  const capNumber = Number(cap);
  const perMonth =
    Number.isFinite(capNumber) && refill.creditsPerLead > 0
      ? Math.floor(capNumber / refill.creditsPerLead)
      : 0;
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (
      !Number.isInteger(capNumber) ||
      capNumber < LEAD_REFILL_MIN_CAP ||
      capNumber > LEAD_REFILL_MAX_CAP
    ) {
      setCapError(
        `Enter a whole number from ${LEAD_REFILL_MIN_CAP} to ${LEAD_REFILL_MAX_CAP.toLocaleString('en-US')}.`,
      );
      return;
    }
    setCapError(undefined);
    save.mutate({ enabled, monthlyCreditCap: capNumber, tiers });
  };
  const disabled = !canEdit || !editable || save.isPending;
  const last = refill.lastRun;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <RefreshCw className="size-4" aria-hidden /> Lead refill
          {refill.enabled && !refill.stoppedReason && <Badge variant="secondary">On</Badge>}
        </CardTitle>
        <CardDescription>
          When fewer than 2 days of leads are waiting, find, check and add new ones and write their
          first emails, within a monthly credit cap. Drafts still wait for your approval.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {refill.stoppedReason && (
          <FormMessage tone="error">
            Refill turned itself off
            {refill.stoppedAt ? ` on ${formatDateTime(refill.stoppedAt)}` : ''}:{' '}
            {LEAD_REFILL_STOP_LABELS[refill.stoppedReason]}
          </FormMessage>
        )}
        {!canEdit && (
          <FormMessage>
            Lead refill finds leads and writes drafts as the person who turns it on. Ask an Owner or
            Admin to change it.
          </FormMessage>
        )}
        <form method="post" noValidate onSubmit={onSubmit} className="space-y-4">
          <label
            htmlFor={`refill-on-${setup.id}`}
            className="flex min-h-11 items-center gap-3 text-sm"
          >
            <Checkbox
              id={`refill-on-${setup.id}`}
              checked={enabled}
              disabled={disabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            Refill leads automatically
          </label>
          <Field
            label="Monthly credit cap"
            error={capError}
            hint={`≈ ${perMonth.toLocaleString('en-US')} new leads a month at ${refill.creditsPerLead} credits each. Used this month: ${refill.creditsUsedThisMonth}.`}
          >
            {(p) => (
              <Input
                {...p}
                inputMode="numeric"
                value={cap}
                disabled={disabled}
                onChange={(e) => setCap(e.target.value)}
                placeholder={String(LEAD_REFILL_DEFAULT_CAP)}
                className="h-11 max-w-40 sm:h-9"
              />
            )}
          </Field>
          <TierPicker legend="Tiers to add" value={tiers} onChange={setTiers} disabled={disabled} />
          {canEdit && editable ? (
            <SubmitButton pending={save.isPending} className="w-full sm:w-auto">
              Save refill
            </SubmitButton>
          ) : null}
        </form>
        {last && (
          <p className="text-sm text-muted-foreground">
            Last refill {formatDateTime(last.createdAt)}: found {last.found}, added {last.enrolled}
            {last.creditBudget !== null ? `, up to ${last.creditBudget} credits` : ''}
            {last.status === 'FAILED' && last.failureCode
              ? `. ${LEAD_RUN_FAILURE_LABELS[last.failureCode]}`
              : '.'}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
