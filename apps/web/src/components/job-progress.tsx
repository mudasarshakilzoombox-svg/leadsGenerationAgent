'use client';

// Background-job progress card (PRD §9 "Loading: background job", 01-frontend §4): step labels,
// counts and percent, announced politely to screen readers. Progress comes from the server, so it
// survives reloads and the user can leave the page.
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Progress } from '@lga/ui/components/misc';
import { cn } from '@lga/ui/lib/utils';
import { Check, Circle, Loader2 } from 'lucide-react';

export interface JobStep {
  key: string;
  label: string;
  /** Shown next to the current step, e.g. "5 of 25 pages". */
  detail?: string;
}

export function JobProgress({
  title,
  description,
  steps,
  currentStep,
  percent,
  className,
}: {
  title: string;
  description?: string;
  steps: JobStep[];
  /** Key of the running step; a key past the last step means everything is done. */
  currentStep: string;
  percent: number;
  className?: string;
}) {
  const currentIndex = steps.findIndex((s) => s.key === currentStep);
  const done = (i: number) => currentIndex === -1 || i < currentIndex;
  const current = steps[currentIndex];
  const rounded = Math.max(0, Math.min(100, Math.round(percent)));
  return (
    <Card className={cn('gap-4', className)}>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        {description && <CardDescription>{description}</CardDescription>}
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="space-y-2">
          <Progress value={rounded} aria-label={`${title}: ${rounded}%`} />
          <p className="tabular text-right text-xs text-muted-foreground">{rounded}%</p>
        </div>
        <ol className="space-y-3">
          {steps.map((step, i) => {
            const state = done(i) ? 'done' : i === currentIndex ? 'current' : 'pending';
            return (
              <li key={step.key} className="flex items-start gap-3">
                <span
                  className={cn(
                    'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full',
                    state === 'done' && 'bg-success/15 text-success-text',
                    state === 'current' && 'text-brand-text',
                    state === 'pending' && 'text-muted-foreground',
                  )}
                  aria-hidden
                >
                  {state === 'done' ? (
                    <Check className="size-3.5" />
                  ) : state === 'current' ? (
                    <Loader2 className="size-4 animate-spin motion-reduce:animate-none" />
                  ) : (
                    <Circle className="size-3" />
                  )}
                </span>
                <span className="min-w-0 text-sm">
                  <span
                    className={cn(state === 'pending' ? 'text-muted-foreground' : 'font-medium')}
                  >
                    {step.label}
                  </span>
                  {state === 'current' && step.detail && (
                    <span className="tabular block text-muted-foreground">{step.detail}</span>
                  )}
                  <span className="sr-only">
                    {state === 'done' ? ' (done)' : state === 'current' ? ' (in progress)' : ''}
                  </span>
                </span>
              </li>
            );
          })}
        </ol>
        {/* Each new step once. Counts change with every poll and would talk without a pause. */}
        <p className="sr-only" aria-live="polite" aria-atomic="true">
          {current ? current.label : 'Done'}
        </p>
        <p className="text-xs text-muted-foreground">
          You can leave this page. The work keeps running and this view picks up where it is.
        </p>
      </CardContent>
    </Card>
  );
}
