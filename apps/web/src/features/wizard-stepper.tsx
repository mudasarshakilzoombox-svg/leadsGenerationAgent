'use client';

import { cn } from '@lga/ui/lib/utils';
import { Check } from 'lucide-react';

// ------------------------------------------------------------------ shared

export const WIZARD_STEPS = [
  { key: 'basics', label: 'Basics' },
  { key: 'leads', label: 'Leads' },
  { key: 'senders', label: 'Senders' },
  { key: 'schedule', label: 'Schedule' },
  { key: 'sequence', label: 'Sequence' },
  { key: 'review', label: 'Review' },
] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number]['key'];

// ------------------------------------------------------------------ stepper

export function WizardStepper({
  current,
  onSelect,
}: {
  current: number;
  onSelect?: (key: WizardStep) => void;
}) {
  return (
    <nav aria-label="Campaign setup" className="space-y-2">
      <p className="text-sm font-medium sm:hidden">
        Step {current + 1} of {WIZARD_STEPS.length}: {WIZARD_STEPS[current]!.label}
      </p>
      <ol className="grid grid-cols-6 gap-1.5 sm:gap-2">
        {WIZARD_STEPS.map((step, i) => {
          const active = i === current;
          const done = i < current;
          const content = (
            <>
              <span
                className={cn(
                  'block h-1.5 w-full rounded-full',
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
                <span className="truncate">{step.label}</span>
              </span>
              <span className="sr-only sm:hidden">{step.label}</span>
            </>
          );
          return (
            <li key={step.key} className="min-w-0">
              {onSelect ? (
                <button
                  type="button"
                  aria-current={active ? 'step' : undefined}
                  onClick={() => onSelect(step.key)}
                  className="flex min-h-11 w-full flex-col justify-center rounded-md text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  {content}
                </button>
              ) : (
                <span aria-current={active ? 'step' : undefined} className="block">
                  {content}
                </span>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
