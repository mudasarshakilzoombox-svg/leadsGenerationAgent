'use client';

// Searchable multi-select (P1.3 ICP editor: industries, countries): a filter box over a
// scrollable checkbox list, with the chosen values as removable chips. No dependency.
import { Badge } from '@lga/ui/components/badge';
import { Input } from '@lga/ui/components/input';
import { cn } from '@lga/ui/lib/utils';
import { X } from 'lucide-react';
import { useId, useMemo, useState } from 'react';

export interface Option {
  value: string;
  label: string;
}

export function MultiSelect({
  id,
  label,
  options,
  value,
  onChange,
  disabled = false,
  placeholder = 'Search…',
  max,
  describedBy,
}: {
  id?: string;
  label: string;
  options: readonly Option[];
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  placeholder?: string;
  max?: number;
  describedBy?: string | undefined;
}) {
  const generated = useId();
  const listId = `${id ?? generated}-list`;
  const [query, setQuery] = useState('');
  const byValue = useMemo(() => new Map(options.map((o) => [o.value, o])), [options]);
  const q = query.trim().toLowerCase();
  const shown = q
    ? options.filter((o) => o.label.toLowerCase().includes(q) || o.value.toLowerCase() === q)
    : options;
  const full = max !== undefined && value.length >= max;
  const toggle = (v: string) =>
    onChange(value.includes(v) ? value.filter((x) => x !== v) : full ? value : [...value, v]);

  return (
    <div className="space-y-2">
      {value.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label={`Selected ${label.toLowerCase()}`}>
          {value.map((v) => (
            <li key={v} className="max-w-full">
              <Badge
                variant="outline"
                className="h-auto max-w-full gap-1 py-0 pr-0 text-left sm:py-1 sm:pr-1 text-sm font-normal whitespace-normal break-words"
              >
                {byValue.get(v)?.label ?? v}
                {!disabled && (
                  <button
                    type="button"
                    className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm hover:bg-accent sm:size-6"
                    aria-label={`Remove ${byValue.get(v)?.label ?? v}`}
                    onClick={() => toggle(v)}
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                )}
              </Badge>
            </li>
          ))}
        </ul>
      )}
      {!disabled && (
        <>
          <Input
            id={id}
            type="search"
            value={query}
            placeholder={placeholder}
            onChange={(e) => setQuery(e.target.value)}
            aria-controls={listId}
            aria-describedby={describedBy}
            autoComplete="off"
          />
          <div
            id={listId}
            role="group"
            aria-label={label}
            className="max-h-48 overflow-y-auto rounded-md border"
          >
            {shown.length === 0 ? (
              <p className="p-3 text-sm text-muted-foreground">No matches.</p>
            ) : (
              shown.map((o) => {
                const checked = value.includes(o.value);
                return (
                  <label
                    key={o.value}
                    className={cn(
                      'flex min-h-11 cursor-pointer items-center gap-3 px-3 text-sm hover:bg-accent sm:min-h-9',
                      !checked && full && 'cursor-not-allowed opacity-50',
                    )}
                  >
                    <input
                      type="checkbox"
                      className="size-4 accent-primary"
                      checked={checked}
                      disabled={!checked && full}
                      onChange={() => toggle(o.value)}
                    />
                    {o.label}
                  </label>
                );
              })
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** Free-text chips (job titles, keywords, domains): Enter or comma adds, × removes. */
export function ChipInput({
  id,
  label,
  value,
  onChange,
  disabled = false,
  placeholder = 'Type and press Enter',
  max = 20,
  maxLength = 80,
  describedBy,
}: {
  id?: string;
  label: string;
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  placeholder?: string;
  max?: number;
  maxLength?: number;
  describedBy?: string | undefined;
}) {
  const [draft, setDraft] = useState('');
  const add = () => {
    const items = draft
      .split(',')
      .map((s) => s.trim().slice(0, maxLength))
      .filter(Boolean);
    if (!items.length) return;
    const next = [...value];
    for (const item of items)
      if (next.length < max && !next.some((v) => v.toLowerCase() === item.toLowerCase()))
        next.push(item);
    onChange(next);
    setDraft('');
  };
  return (
    <div className="space-y-2">
      {value.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label={label}>
          {value.map((v) => (
            <li key={v} className="max-w-full">
              <Badge
                variant="outline"
                className="h-auto max-w-full gap-1 py-0 pr-0 text-left sm:py-1 sm:pr-1 text-sm font-normal whitespace-normal break-words"
              >
                {v}
                {!disabled && (
                  <button
                    type="button"
                    className="inline-flex size-11 shrink-0 items-center justify-center rounded-sm hover:bg-accent sm:size-6"
                    aria-label={`Remove ${v}`}
                    onClick={() => onChange(value.filter((x) => x !== v))}
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                )}
              </Badge>
            </li>
          ))}
        </ul>
      )}
      {!disabled && (
        <Input
          id={id}
          value={draft}
          placeholder={value.length >= max ? `Up to ${max}` : placeholder}
          disabled={value.length >= max}
          aria-describedby={describedBy}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={add}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault();
              add();
            } else if (e.key === 'Backspace' && !draft && value.length) {
              onChange(value.slice(0, -1));
            }
          }}
        />
      )}
    </div>
  );
}
