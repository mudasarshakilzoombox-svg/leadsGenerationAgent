'use client';

// PRD WS-08 (P1.4, ADR-0043): the guided first run. Website → review the profile → review the
// proposed ICPs → activate one, with a one-time milestone at the end. The step comes from the
// server on every load (derived from the records), so leaving and coming back resumes.

export function StepTitle({ title, text }: { title: string; text: string }) {
  return (
    <div className="space-y-1">
      <h2 id="step-title" className="text-lg font-semibold">
        {title}
      </h2>
      <p className="text-sm text-muted-foreground">{text}</p>
    </div>
  );
}
