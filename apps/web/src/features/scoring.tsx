'use client';

// Lead scoring v1 (PRD SCO-01 to SCO-05, ADR-0052): the score cell of the leads grids, the score
// cards on the contact detail (breakdown with reasons, override, disqualify, history), the
// scoring weights of the ICP editor and the rescore card with progress.
import {
  DEFAULT_SCORING_WEIGHTS,
  SCORE_COMPONENT_LABELS,
  SCORE_COMPONENTS,
  type ScoringWeights,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Input } from '@lga/ui/components/input';
import { RotateCcw } from 'lucide-react';
import { Field } from '@/components/forms';
import { TIER_RANGE } from './lead-score';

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
