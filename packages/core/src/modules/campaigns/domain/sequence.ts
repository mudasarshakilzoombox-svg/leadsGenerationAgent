import type { StepIntent, ThreadMode } from '@lga/contracts';
import { MAX_SEQUENCE_STEPS } from '@lga/contracts';

/**
 * Sequence builder rules (CAM-03, ADR-0057), pure. P3.2 proposes a fixed sequence; AI-written
 * steps arrive with the copywriter (P3.3).
 */
export type SequenceStep = {
  intent: StepIntent;
  /** Days after the previous step (step 1: 0). */
  delayDays: number;
  businessDaysOnly: boolean;
  threadMode: ThreadMode;
  aiInstructions: string | null;
};

/** PRD CAM-03 AC1: intro, follow-up, value-add, break-up at +0, +3, +4, +5 business days. */
export const DEFAULT_SEQUENCE: readonly SequenceStep[] = [
  {
    intent: 'INTRO',
    delayDays: 0,
    businessDaysOnly: true,
    threadMode: 'NEW_THREAD',
    aiInstructions: null,
  },
  {
    intent: 'FOLLOW_UP',
    delayDays: 3,
    businessDaysOnly: true,
    threadMode: 'REPLY_IN_THREAD',
    aiInstructions: null,
  },
  {
    intent: 'VALUE_ADD',
    delayDays: 4,
    businessDaysOnly: true,
    threadMode: 'REPLY_IN_THREAD',
    aiInstructions: null,
  },
  {
    intent: 'BREAKUP',
    delayDays: 5,
    businessDaysOnly: true,
    threadMode: 'REPLY_IN_THREAD',
    aiInstructions: null,
  },
];

/**
 * A new step appended to a sequence: follow-ups reply in the same thread (CAM-03 AC3) three
 * business days after the previous step.
 */
export function nextStepTemplate(existing: readonly Pick<SequenceStep, 'intent'>[]): SequenceStep {
  if (existing.length === 0) return { ...DEFAULT_SEQUENCE[0]! };
  return {
    intent: 'FOLLOW_UP',
    delayDays: 3,
    businessDaysOnly: true,
    threadMode: 'REPLY_IN_THREAD',
    aiInstructions: null,
  };
}

export type SequenceProblem =
  | { code: 'EMPTY' }
  | { code: 'TOO_MANY'; max: number }
  | { code: 'FIRST_STEP_DELAY' }
  | { code: 'FIRST_STEP_THREAD' };

/** Problems that make a sequence unusable (the API rejects them; the review step lists them). */
export function sequenceProblems(steps: readonly SequenceStep[]): SequenceProblem[] {
  const out: SequenceProblem[] = [];
  if (steps.length === 0) out.push({ code: 'EMPTY' });
  if (steps.length > MAX_SEQUENCE_STEPS) out.push({ code: 'TOO_MANY', max: MAX_SEQUENCE_STEPS });
  const first = steps[0];
  if (first && first.delayDays !== 0) out.push({ code: 'FIRST_STEP_DELAY' });
  if (first && first.threadMode !== 'NEW_THREAD') out.push({ code: 'FIRST_STEP_THREAD' });
  return out;
}

/**
 * Days from the first email to each step, counting business days as Monday to Friday and
 * assuming a Monday start (the wizard's "Day 0, Day 3, …" preview).
 */
export function sequenceTimeline(
  steps: readonly Pick<SequenceStep, 'delayDays' | 'businessDaysOnly'>[],
): number[] {
  let day = 0;
  // Weekday of `day` with day 0 on a Monday: 0 = Monday … 6 = Sunday.
  const weekday = (d: number) => d % 7;
  return steps.map((s, i) => {
    if (i === 0) return day;
    if (!s.businessDaysOnly) {
      day += s.delayDays;
      return day;
    }
    let left = s.delayDays;
    while (left > 0) {
      day += 1;
      if (weekday(day) < 5) left--;
    }
    while (weekday(day) >= 5) day += 1;
    return day;
  });
}
