'use client';

// Campaign wizard (PRD CAM-01, CAM-02, CAM-03, CAM-06, CAM-07; ADR-0057). New campaigns start
// on Basics; once created, every step autosaves (800 ms debounce, If-Match on the campaign's row
// version). A concurrent change shows a reload prompt instead of overwriting. Review hosts the
// launch panel (drafts, launch checks, Launch or Submit for approval: P3.3, ADR-0058).
import {
  type CampaignSetup,
  CampaignSetupSchema,
  type CampaignStepInput,
  MAX_SEQUENCE_STEPS,
  MAX_STEP_DELAY_DAYS,
  MAX_STEP_INSTRUCTIONS,
  MAX_TEMPLATE_BODY,
  MAX_TEMPLATE_SUBJECT,
  MERGE_FIELDS,
  type MergeField,
  ReplaceSequenceRequestSchema,
  STEP_INTENT_LABELS,
  STEP_INTENTS,
  type StepIntent,
  type ThreadMode,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Checkbox } from '@lga/ui/components/checkbox';
import { Input, Textarea } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useMutation } from '@tanstack/react-query';
import { AlertTriangle, ArrowDown, ArrowUp, Loader2, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Field, FormMessage } from '@/components/forms';
import { ComingSoon } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { PHASE } from '@/lib/navigation';
import { useWorkspace } from '@/lib/workspace-context';
import { Autosave, isStale, StepCard } from './wizard-common';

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
      <summary className="min-h-11 cursor-pointer content-center font-medium sm:min-h-6">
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
