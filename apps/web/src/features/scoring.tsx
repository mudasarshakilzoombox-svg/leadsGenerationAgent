'use client';

// Lead scoring v1 (PRD SCO-01 to SCO-05, ADR-0052): the score cell of the leads grids, the score
// cards on the contact detail (breakdown with reasons, override, disqualify, history), the
// scoring weights of the ICP editor and the rescore card with progress.
import {
  ContactDetailSchema,
  DEFAULT_SCORING_WEIGHTS,
  type IcpScoring,
  IcpScoringSchema,
  type LeadItem,
  type LeadScoreCard,
  LeadScoreCardSchema,
  type ReasonOutcome,
  SCORE_COMPONENT_LABELS,
  SCORE_COMPONENTS,
  type ScoreReason,
  type ScoringWeights,
  TIER_THRESHOLDS,
  type Tier,
  TIERS,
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
import { Progress, Tooltip, TooltipContent, TooltipTrigger } from '@lga/ui/components/misc';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { cn } from '@lga/ui/lib/utils';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Ban,
  Check,
  Loader2,
  Minus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';
import { ScoreBadge } from '@/components/data';
import { Field, SubmitButton } from '@/components/forms';
import { JobProgress } from '@/components/job-progress';
import { ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { formatDate, formatDateTime } from '@/lib/format';
import { useCan, useWorkspace } from '@/lib/workspace-context';

const TIER_RANGE: Record<Tier, string> = {
  A: `${TIER_THRESHOLDS.A}–100`,
  B: `${TIER_THRESHOLDS.B}–${TIER_THRESHOLDS.A - 1}`,
  C: `${TIER_THRESHOLDS.C}–${TIER_THRESHOLDS.B - 1}`,
  D: `0–${TIER_THRESHOLDS.C - 1}`,
};

const OUTCOME: Record<ReasonOutcome, { icon: typeof Check; className: string; label: string }> = {
  MATCH: { icon: Check, className: 'text-success', label: 'Matches' },
  PARTIAL: { icon: Minus, className: 'text-warning', label: 'Partly' },
  UNKNOWN: { icon: Minus, className: 'text-muted-foreground', label: 'Unknown' },
  MISS: { icon: X, className: 'text-destructive-text', label: 'Does not match' },
};

function ReasonLine({ reason }: { reason: ScoreReason }) {
  const o = OUTCOME[reason.outcome];
  const Icon = o.icon;
  return (
    <li className="flex items-start gap-2 text-sm">
      <Icon className={cn('mt-0.5 size-4 shrink-0', o.className)} aria-hidden />
      <span>
        <span className="sr-only">{o.label}: </span>
        {reason.text}
      </span>
    </li>
  );
}

// ------------------------------------------------------------------ grid cell

/** Score, tier and flags for the leads grids; the top reasons on hover or focus (SCO-02). */
export function LeadScoreCell({ lead }: { lead: LeadItem }) {
  const flags = (
    <>
      {lead.stage === 'DISQUALIFIED' && (
        <Badge variant="outline" className="text-destructive-text">
          Disqualified
        </Badge>
      )}
      {lead.stage === 'NOT_INTERESTED' && <Badge variant="outline">Not interested</Badge>}
      {lead.tierOverridden && <Badge variant="outline">Overridden</Badge>}
      {lead.scoringPending && !lead.tier && (
        <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
          <Loader2 className="size-3 animate-spin" aria-hidden /> Scoring…
        </span>
      )}
    </>
  );
  const badge = <ScoreBadge tier={lead.tier} score={lead.score} />;
  if (lead.topReasons.length === 0) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        {lead.scoringPending && !lead.tier ? null : badge}
        {flags}
      </span>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className="rounded-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            onClick={(e) => e.stopPropagation()}
          >
            {badge}
            {/* The visible score stays part of the accessible name (WCAG 2.5.3). */}
            <span className="sr-only">{`: ${lead.topReasons.map((r) => r.text).join('; ')}`}</span>
          </button>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">
          <ul className="space-y-1">
            {lead.topReasons.map((r) => (
              <li key={`${r.component}-${r.code}`}>
                {r.outcome === 'MATCH' ? '✓' : '✗'} {r.text}
              </li>
            ))}
          </ul>
        </TooltipContent>
      </Tooltip>
      {flags}
    </span>
  );
}

// ------------------------------------------------------------------ contact detail cards

/**
 * The lead score cards of a contact (SCO-02, SCO-03): polls while a score is being computed;
 * people with `contacts.edit` override the tier or disqualify, and undo either.
 */
export function LeadScoresCard({
  contactId,
  leads: initial,
}: {
  contactId: string;
  leads: LeadScoreCard[];
}) {
  const { base, membership } = useWorkspace();
  const key = ['ws', membership.workspace.id, 'contact-scores', contactId];
  const query = useQuery({
    queryKey: key,
    queryFn: async () => (await api(`${base}/contacts/${contactId}`, ContactDetailSchema)).leads,
    initialData: initial,
    // The server rendered these; refetch only while a score is pending.
    staleTime: 30_000,
    refetchInterval: (q) => ((q.state.data ?? []).some((l) => l.scoringPending) ? 5_000 : false),
  });
  const leads = query.data;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Lead score</CardTitle>
        <CardDescription>Why this contact fits, per ICP</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {query.isError && <ErrorPanel onRetry={() => void query.refetch()} />}
        {leads.length === 0 && (
          <p className="text-sm text-muted-foreground">
            Not a lead for any ICP yet. Add the contact to a list for an ICP to score it.
          </p>
        )}
        {leads.map((lead) => (
          <LeadScore key={lead.id} lead={lead} queryKey={key} />
        ))}
      </CardContent>
    </Card>
  );
}

function LeadScore({ lead, queryKey }: { lead: LeadScoreCard; queryKey: unknown[] }) {
  const { base, membership } = useWorkspace();
  const qc = useQueryClient();
  const canEdit = useCan('contacts.edit');
  const [overriding, setOverriding] = useState(false);
  const [disqualifying, setDisqualifying] = useState(false);

  const replace = (card: LeadScoreCard) => {
    qc.setQueryData<LeadScoreCard[]>(queryKey, (old) =>
      (old ?? []).map((l) => (l.id === card.id ? card : l)),
    );
    // Grids and lists show the tier too.
    void qc.invalidateQueries({
      queryKey: ['ws', membership.workspace.id],
      predicate: (q) => q.queryKey[2] !== 'contact-scores',
    });
  };
  const action = useMutation({
    mutationFn: (kind: 'clear' | 'requalify') =>
      kind === 'clear'
        ? api(`${base}/leads/${lead.id}/tier-override`, LeadScoreCardSchema, { method: 'DELETE' })
        : api(`${base}/leads/${lead.id}/requalify`, LeadScoreCardSchema, { method: 'POST' }),
    onSuccess: (card, kind) => {
      replace(card);
      toast.success(
        kind === 'clear'
          ? `Override removed. The computed tier applies again.`
          : 'Lead requalified.',
      );
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const disqualified = lead.disqualified !== null;
  const notInterested = lead.stage === 'NOT_INTERESTED';
  return (
    <section aria-label={`Score for ${lead.icp.name}`} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-medium">
            {lead.icp.name}{' '}
            <span className="font-normal text-muted-foreground">v{lead.icp.version}</span>
          </p>
          {lead.persona && <p className="text-xs text-muted-foreground">Persona: {lead.persona}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {lead.scoringPending && (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
              <Loader2 className="size-3 animate-spin" aria-hidden /> Scoring…
            </span>
          )}
          {disqualified && (
            <Badge variant="outline" className="text-destructive-text">
              Disqualified
            </Badge>
          )}
          {notInterested && <Badge variant="outline">Not interested</Badge>}
          {lead.override && <Badge variant="outline">Overridden</Badge>}
          <ScoreBadge tier={lead.tier} score={lead.score} />
        </div>
      </div>

      {lead.override && (
        <p className="rounded-md border bg-muted/40 p-3 text-sm">
          Tier {lead.override.tier} set by {lead.override.byName ?? 'a former member'}
          {lead.override.at ? ` on ${formatDate(lead.override.at)}` : ''}
          {lead.override.reason ? `: “${lead.override.reason}”` : ''}.{' '}
          {lead.computedTier && (
            <span className="text-muted-foreground">Computed tier: {lead.computedTier}.</span>
          )}
        </p>
      )}
      {lead.disqualified && (
        <p className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm">
          Disqualified{lead.disqualified.at ? ` on ${formatDate(lead.disqualified.at)}` : ''}
          {lead.disqualified.reason ? `: “${lead.disqualified.reason}”` : ''}. It is skipped when
          enrolling campaigns.
        </p>
      )}

      {notInterested && (
        <p className="rounded-md border bg-muted/40 p-3 text-sm">
          Replied that they are not interested. They are skipped when enrolling campaigns for this
          ICP until you requalify the lead.
        </p>
      )}

      {lead.breakdown ? (
        <>
          <dl className="space-y-2">
            {SCORE_COMPONENTS.map((c) => (
              <div key={c} className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1">
                <dt className="text-sm">
                  {SCORE_COMPONENT_LABELS[c]}{' '}
                  <span className="text-xs text-muted-foreground">
                    ({lead.breakdown!.weights[c]}% of the score)
                  </span>
                </dt>
                <dd className="tabular text-sm font-medium">{lead.breakdown![c]}</dd>
                <dd className="col-span-2">
                  <Progress
                    value={lead.breakdown![c]}
                    className="h-1.5"
                    aria-label={`${SCORE_COMPONENT_LABELS[c]} ${lead.breakdown![c]} of 100`}
                  />
                </dd>
              </div>
            ))}
          </dl>
          <ul className="space-y-1" aria-label="Score reasons">
            {lead.breakdown.reasons.map((r) => (
              <ReasonLine key={`${r.component}-${r.code}`} reason={r} />
            ))}
          </ul>
        </>
      ) : (
        !lead.scoringPending && (
          <p className="text-sm text-muted-foreground">No breakdown yet: it is scored shortly.</p>
        )
      )}

      {lead.history.length > 1 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">Score history</summary>
          <ol className="mt-2 space-y-1">
            {lead.history.map((h) => (
              <li key={h.computedAt} className="flex justify-between gap-3">
                <span>
                  {h.score} · tier {h.tier}{' '}
                  <span className="text-muted-foreground">(ICP v{h.icpVersion})</span>
                </span>
                <span className="text-muted-foreground">{formatDateTime(h.computedAt)}</span>
              </li>
            ))}
          </ol>
        </details>
      )}

      {canEdit && (
        <div className="flex flex-wrap gap-2">
          {lead.override ? (
            <Button
              variant="outline"
              size="sm"
              className="min-h-11 sm:min-h-8"
              disabled={action.isPending}
              onClick={() => action.mutate('clear')}
            >
              <RotateCcw aria-hidden /> Clear override
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              className="min-h-11 sm:min-h-8"
              onClick={() => setOverriding(true)}
            >
              <SlidersHorizontal aria-hidden /> Override tier
            </Button>
          )}
          {disqualified || notInterested ? (
            <Button
              variant="outline"
              size="sm"
              className="min-h-11 sm:min-h-8"
              disabled={action.isPending}
              onClick={() => action.mutate('requalify')}
            >
              <RotateCcw aria-hidden /> Requalify
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              className="min-h-11 text-destructive-text sm:min-h-8"
              onClick={() => setDisqualifying(true)}
            >
              <Ban aria-hidden /> Disqualify
            </Button>
          )}
        </div>
      )}
      <ReasonDialog
        open={overriding}
        onOpenChange={setOverriding}
        lead={lead}
        mode="override"
        onDone={(card) => {
          replace(card);
          toast.success(`Tier set to ${card.tier}.`);
        }}
      />
      <ReasonDialog
        open={disqualifying}
        onOpenChange={setDisqualifying}
        lead={lead}
        mode="disqualify"
        onDone={(card) => {
          replace(card);
          toast.success('Lead disqualified.');
        }}
      />
    </section>
  );
}

function ReasonDialog({
  open,
  onOpenChange,
  lead,
  mode,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lead: LeadScoreCard;
  mode: 'override' | 'disqualify';
  onDone: (card: LeadScoreCard) => void;
}) {
  const { base } = useWorkspace();
  const [tier, setTier] = useState<Tier>(lead.tier ?? 'A');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () =>
      mode === 'override'
        ? api(`${base}/leads/${lead.id}/tier-override`, LeadScoreCardSchema, {
            method: 'PUT',
            body: { tier, reason: reason.trim() },
          })
        : api(`${base}/leads/${lead.id}/disqualify`, LeadScoreCardSchema, {
            method: 'POST',
            body: { reason: reason.trim() },
          }),
    onSuccess: (card) => {
      onOpenChange(false);
      setReason('');
      onDone(card);
    },
    onError: (e) => setError(errorMessage(e)),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!reason.trim()) {
      setError('Give a reason.');
      return;
    }
    save.mutate();
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{mode === 'override' ? 'Override tier' : 'Disqualify lead'}</DialogTitle>
          <DialogDescription>
            {mode === 'override'
              ? 'Your tier replaces the computed one, also after rescoring, until you clear it.'
              : 'Disqualified leads are skipped when enrolling campaigns. You can requalify later.'}
          </DialogDescription>
        </DialogHeader>
        <form method="post" noValidate className="space-y-4" onSubmit={submit}>
          {mode === 'override' && (
            <Field label="Tier">
              {(p) => (
                <Select value={tier} onValueChange={(v) => setTier(v as Tier)}>
                  <SelectTrigger id={p.id} className="min-h-11 w-full sm:min-h-9">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {TIERS.map((t) => (
                      <SelectItem key={t} value={t}>
                        Tier {t} (score {TIER_RANGE[t]})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
          )}
          <Field
            label="Reason"
            error={error ?? undefined}
            hint="Visible to your team on this lead."
          >
            {(p) => (
              <Textarea
                {...p}
                rows={3}
                maxLength={500}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            )}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton
              pending={save.isPending}
              variant={mode === 'disqualify' ? 'destructive' : 'default'}
            >
              {mode === 'override' ? 'Set tier' : 'Disqualify'}
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ------------------------------------------------------------------ ICP: weights and rescoring

/** Problem with a set of weights, or null when they are valid (SCO-01 AC2). */
export function weightsError(w: ScoringWeights): string | null {
  const values = SCORE_COMPONENTS.map((c) => w[c]);
  if (values.some((v) => !Number.isInteger(v) || v < 0 || v > 100)) {
    return 'Use whole numbers from 0 to 100.';
  }
  const sum = values.reduce((a, b) => a + b, 0);
  return sum === 100 ? null : `The weights add up to ${sum}. Make them add up to 100.`;
}

/** Three weights with a live total (ICP editor, SCO-01 AC2). */
export function ScoringWeightsField({
  value,
  onChange,
  disabled = false,
}: {
  value: ScoringWeights;
  onChange: (next: ScoringWeights) => void;
  disabled?: boolean;
}) {
  const error = weightsError(value);
  const isDefault = SCORE_COMPONENTS.every((c) => value[c] === DEFAULT_SCORING_WEIGHTS[c]);
  const sum = SCORE_COMPONENTS.reduce((a, c) => a + (Number.isFinite(value[c]) ? value[c] : 0), 0);
  return (
    <fieldset className="space-y-3" disabled={disabled}>
      <legend className="text-sm font-medium">Scoring weights</legend>
      <p className="text-xs text-muted-foreground">
        How much each part counts in a lead&apos;s score. Tiers: A {TIER_RANGE.A}, B {TIER_RANGE.B},
        C {TIER_RANGE.C}, D {TIER_RANGE.D}.
      </p>
      <div className="grid gap-3 sm:grid-cols-3">
        {SCORE_COMPONENTS.map((c) => (
          <Field key={c} label={`${SCORE_COMPONENT_LABELS[c]} (%)`}>
            {(p) => (
              <Input
                {...p}
                aria-invalid={Boolean(error)}
                type="number"
                inputMode="numeric"
                min={0}
                max={100}
                step={1}
                className="min-h-11 sm:min-h-9"
                value={Number.isFinite(value[c]) ? value[c] : ''}
                onChange={(e) =>
                  onChange({
                    ...value,
                    [c]: e.target.value === '' ? Number.NaN : Number(e.target.value),
                  })
                }
              />
            )}
          </Field>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span
          role={error ? 'alert' : undefined}
          className={error ? 'text-destructive-text' : 'text-muted-foreground'}
        >
          {error ?? `Total ${sum}%`}
        </span>
        {!isDefault && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 sm:min-h-8"
            onClick={() => onChange({ ...DEFAULT_SCORING_WEIGHTS })}
          >
            <RotateCcw aria-hidden /> Reset to defaults (50/30/20)
          </Button>
        )}
      </div>
    </fieldset>
  );
}

/**
 * Lead scores of an active ICP version (SCO-04, ICP-03 AC2): counts, "Rescore" (moving leads of
 * older versions to this one) and live progress from the server while leads are pending.
 */
export function IcpScoringCard({ icpId }: { icpId: string }) {
  const { base, membership } = useWorkspace();
  const qc = useQueryClient();
  const canEdit = useCan('contacts.edit');
  const key = ['ws', membership.workspace.id, 'icp-scoring', icpId];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api(`${base}/icps/${icpId}/scoring`, IcpScoringSchema),
    refetchInterval: (q) => ((q.state.data?.leads.pending ?? 0) > 0 ? 3_000 : false),
  });
  const rescore = useMutation({
    mutationFn: () =>
      api(`${base}/leads/rescore`, IcpScoringSchema, { method: 'POST', body: { icpId } }),
    onSuccess: (data) => {
      qc.setQueryData(key, data);
      toast.success(`Rescoring ${data.leads.total} leads with version ${data.version}.`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  if (query.isPending) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Lead scores</CardTitle>
          <CardDescription>Loading…</CardDescription>
        </CardHeader>
      </Card>
    );
  }
  if (query.isError) return <ErrorPanel onRetry={() => void query.refetch()} />;
  const data: IcpScoring = query.data;
  const { total, pending, onOlderVersions } = data.leads;
  const toRescore = total + onOlderVersions;
  return (
    <div className="space-y-3">
      {pending > 0 ? (
        <JobProgress
          title="Scoring leads"
          description="You can leave this page; scoring continues."
          steps={[
            { key: 'queued', label: 'Leads queued' },
            { key: 'scoring', label: 'Scoring', detail: `${total - pending} of ${total} leads` },
            { key: 'done', label: 'Done' },
          ]}
          currentStep="scoring"
          percent={total ? ((total - pending) / total) * 100 : 0}
        />
      ) : (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Lead scores</CardTitle>
            <CardDescription>
              {total === 0 && onOlderVersions === 0
                ? 'No leads for this ICP yet. Run discovery or import a CSV to add some.'
                : onOlderVersions > 0
                  ? `${total} leads use version ${data.version}. ${onOlderVersions} still keep the score of an earlier version.`
                  : `${total} leads are scored with version ${data.version}.`}
            </CardDescription>
          </CardHeader>
          {canEdit && toRescore > 0 && (
            <CardContent>
              <Button
                variant={onOlderVersions > 0 ? 'default' : 'outline'}
                className="min-h-11 sm:min-h-9"
                disabled={rescore.isPending || data.status !== 'ACTIVE'}
                onClick={() => rescore.mutate()}
              >
                {rescore.isPending ? (
                  <Loader2 className="animate-spin" aria-hidden />
                ) : (
                  <RefreshCw aria-hidden />
                )}
                {onOlderVersions > 0
                  ? `Rescore with version ${data.version}`
                  : `Rescore ${toRescore} leads`}
              </Button>
            </CardContent>
          )}
        </Card>
      )}
    </div>
  );
}
