'use client';

import { LocalTime, useLocalDates } from '@/components/local-time';
import {
  ContactDetailSchema,
  type LeadScoreCard,
  LeadScoreCardSchema,
  SCORE_COMPONENT_LABELS,
  SCORE_COMPONENTS,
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
import { Textarea } from '@lga/ui/components/input';
import { Progress } from '@lga/ui/components/misc';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Loader2, RotateCcw, SlidersHorizontal } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';
import { ScoreBadge } from '@/components/data';
import { Field, SubmitButton } from '@/components/forms';
import { ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';

import { useCan, useWorkspace } from '@/lib/workspace-context';
import { ReasonLine, TIER_RANGE } from './lead-score';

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
        {query.isError && <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />}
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
  const { localDate } = useLocalDates();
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
          {lead.override.at ? ` on ${localDate(lead.override.at)}` : ''}
          {lead.override.reason ? `: “${lead.override.reason}”` : ''}.{' '}
          {lead.computedTier && (
            <span className="text-muted-foreground">Computed tier: {lead.computedTier}.</span>
          )}
        </p>
      )}
      {lead.disqualified && (
        <p className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm">
          Disqualified{lead.disqualified.at ? ` on ${localDate(lead.disqualified.at)}` : ''}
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
          <summary className="min-h-11 cursor-pointer content-center text-muted-foreground sm:min-h-6">
            Score history
          </summary>
          <ol className="mt-2 space-y-1">
            {lead.history.map((h) => (
              <li key={h.computedAt} className="flex justify-between gap-3">
                <span>
                  {h.score} · tier {h.tier}{' '}
                  <span className="text-muted-foreground">(ICP v{h.icpVersion})</span>
                </span>
                <span className="text-muted-foreground">
                  <LocalTime iso={h.computedAt} time />
                </span>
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
