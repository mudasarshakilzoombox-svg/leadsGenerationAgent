'use client';

// Draft review queue (PRD APR-01, CAM-04, CAM-05; ADR-0058): a list of a campaign's drafts with
// filters next to the open draft. Lint issues are inline (blocking ones highlighted), the facts
// the draft used are listed with their sources. Keyboard: A approve, E edit, R regenerate,
// J/K next/previous, Esc closes the editor. Below `lg` it becomes one card at a time.
import { type ReactNode } from 'react';

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="ml-1 hidden rounded border px-1 font-mono text-[0.625rem] text-muted-foreground lg:inline">
      {children}
    </kbd>
  );
}
