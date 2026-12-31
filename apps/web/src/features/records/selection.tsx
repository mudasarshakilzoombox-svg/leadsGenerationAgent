'use client';

import { Button } from '@lga/ui/components/button';
import { SquareCheck, X } from 'lucide-react';
import { type ReactNode, useState } from 'react';

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

// ------------------------------------------------------------------ selection and bulk bar

/** Selected ids across pages (cleared when filters change). */
export function useSelection() {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [mobileActive, setMobileActive] = useState(false);
  return {
    selected,
    mobileActive,
    setMobileActive,
    onToggle: (id: string) =>
      setSelected((prev) => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    onTogglePage: (ids: string[], checked: boolean) =>
      setSelected((prev) => {
        const next = new Set(prev);
        for (const id of ids) {
          if (checked) next.add(id);
          else next.delete(id);
        }
        return next;
      }),
    clear: () => {
      setSelected(new Set());
      setMobileActive(false);
    },
  };
}
export type Selection = ReturnType<typeof useSelection>;

/** The mobile "Select" toggle (desktop has the checkbox column). */
export function SelectToggle({ selection }: { selection: Selection }) {
  return (
    <Button
      type="button"
      variant={selection.mobileActive ? 'secondary' : 'outline'}
      className="min-h-11 sm:hidden"
      aria-pressed={selection.mobileActive}
      onClick={() => (selection.mobileActive ? selection.clear() : selection.setMobileActive(true))}
    >
      <SquareCheck aria-hidden /> {selection.mobileActive ? 'Done' : 'Select'}
    </Button>
  );
}

/**
 * Sticky bar with the selection count and bulk actions. Sits above the bottom navigation on
 * mobile, where bulk work is possible but desktop is recommended (PRD §10.2).
 */
export function BulkBar({
  count,
  onClear,
  children,
}: {
  count: number;
  onClear: () => void;
  children: ReactNode;
}) {
  if (count === 0) return null;
  return (
    <div
      role="region"
      aria-label="Bulk actions"
      className="fixed inset-x-2 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-30 rounded-xl border bg-background p-2 shadow-lg sm:sticky sm:inset-x-auto sm:bottom-4"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="px-2 text-sm font-medium" aria-live="polite">
          {plural(count, 'selected', 'selected')}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="min-h-11 sm:min-h-8"
          onClick={onClear}
        >
          <X aria-hidden /> Clear
        </Button>
        <div className="flex flex-wrap items-center gap-2 sm:ml-auto">{children}</div>
      </div>
      <p className="px-2 pt-1 text-xs text-muted-foreground sm:hidden">
        Desktop recommended for large selections.
      </p>
    </div>
  );
}
