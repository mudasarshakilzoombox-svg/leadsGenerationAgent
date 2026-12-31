'use client';

import { cn } from '@lga/ui/lib/utils';
import { AlertTriangle, Check, CheckCircle2, Link2, RotateCcw, X } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useReducedMotion } from './motion';

// Demo drafts at `.example` companies; nothing here is a real person or customer.
const DRAFTS = [
  {
    name: 'Grace Lin',
    title: 'Fleet Manager',
    company: 'Northgate Couriers',
    tier: 'A',
    subject: 'Charging stops on Northgate routes',
    body: [
      ['Hi Grace, I read that Northgate ', ['added forty electric vans to the fleet'], '.'],
      [
        'Range changes how routes should be built: charging stops, shorter loops, fewer late drops. Routewise plans for that automatically.',
      ],
      ['Open to a short call on Thursday?'],
    ],
    fact: { text: 'Added forty electric vans to the fleet', source: 'northgate.example/news' },
    lint: [
      { ok: true, text: '84 words, inside the length limit' },
      { ok: true, text: 'Every claim has a source' },
      { ok: true, text: 'No links outside your allowlist' },
    ],
  },
  {
    name: 'Omar Haddad',
    title: 'Distribution Lead',
    company: 'Saltmarsh Wholesale',
    tier: 'B',
    subject: 'Bristol depot routes',
    body: [
      ['Hi Omar, congratulations on ', ['the new depot in Bristol'], '.'],
      [
        'A second depot is the moment route planning outgrows a spreadsheet. ',
        { warn: 'Act now' },
        ' to be ready before the autumn peak.',
      ],
      ['Worth a quick look?'],
    ],
    fact: { text: 'Opened a depot in Bristol', source: 'saltmarsh.example/about' },
    lint: [
      { ok: true, text: '61 words, inside the length limit' },
      { ok: true, text: 'Every claim has a source' },
      { ok: false, text: 'Spam phrase: “act now”' },
    ],
  },
  {
    name: 'Elena Rossi',
    title: 'Head of Logistics',
    company: 'Verdant Grocers',
    tier: 'A',
    subject: 'Store deliveries at Verdant',
    body: [
      ['Hi Elena, I noticed Verdant ', ['now delivers to 120 stores'], ' from two hubs.'],
      [
        'At that size, small route changes add up to hours each week. Routewise shows you where in a ten-minute walkthrough.',
      ],
      ['Would next Tuesday suit?'],
    ],
    fact: { text: 'Delivers to 120 stores from two hubs', source: 'verdant.example/company' },
    lint: [
      { ok: true, text: '72 words, inside the length limit' },
      { ok: true, text: 'Every claim has a source' },
      { ok: true, text: 'No links outside your allowlist' },
    ],
  },
] as const;

type Decision = 'approved' | 'rejected';
type Part = string | readonly [string] | { readonly warn: string };

/** Interactive review queue: approve or reject three demo drafts (keys A and R work too). */
export function ReviewDemo() {
  const reduced = useReducedMotion();
  const [index, setIndex] = useState(0);
  const [leaving, setLeaving] = useState<Decision | null>(null);
  const [decisions, setDecisions] = useState<Decision[]>([]);
  const [announcement, setAnnouncement] = useState('');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const done = index >= DRAFTS.length;
  const draft = DRAFTS[Math.min(index, DRAFTS.length - 1)]!;

  const decide = (decision: Decision) => {
    if (done || leaving) return;
    setLeaving(decision);
    setAnnouncement(`${draft.name}: draft ${decision}.`);
    timer.current = window.setTimeout(
      () => {
        setDecisions((d) => [...d, decision]);
        setIndex((i) => i + 1);
        setLeaving(null);
      },
      reduced ? 0 : 420,
    );
  };

  const restart = () => {
    setIndex(0);
    setDecisions([]);
    setAnnouncement('Queue restarted.');
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.target instanceof HTMLButtonElement && event.key === 'Enter') return;
    const key = event.key.toLowerCase();
    if (key === 'a') decide('approved');
    if (key === 'r') decide('rejected');
  };

  return (
    <div
      role="group"
      aria-label="Try the review queue"
      onKeyDown={onKeyDown}
      className="relative mx-auto w-full max-w-xl"
    >
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
      {/* Cards waiting behind the current one */}
      {!done &&
        [2, 1].map((depth) =>
          index + depth < DRAFTS.length ? (
            <div
              key={depth}
              aria-hidden
              className="absolute inset-x-0 top-0 h-full rounded-2xl border bg-card shadow-sm transition-transform duration-500"
              style={{ transform: `translateY(${depth * 14}px) scale(${1 - depth * 0.04})` }}
            />
          ) : null,
        )}

      {done ? (
        <div className="relative flex min-h-[29rem] flex-col items-center justify-center gap-4 rounded-2xl border bg-card p-8 text-center shadow-xl">
          <span className="mk-pop flex size-14 items-center justify-center rounded-full bg-brand/15 text-brand-text">
            <CheckCircle2 className="size-7" aria-hidden />
          </span>
          <div className="space-y-1">
            <p className="text-lg font-semibold">Queue clear</p>
            <p className="text-sm text-muted-foreground">
              {decisions.filter((d) => d === 'approved').length} approved and scheduled,{' '}
              {decisions.filter((d) => d === 'rejected').length} rejected. Rejected leads are never
              emailed.
            </p>
          </div>
          <button
            type="button"
            onClick={restart}
            className="inline-flex h-11 items-center gap-2 rounded-full border px-5 text-sm font-medium transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <RotateCcw className="size-4" aria-hidden /> Run the queue again
          </button>
        </div>
      ) : (
        <article
          key={index}
          aria-label={`Draft for ${draft.name}`}
          className={cn(
            'relative rounded-2xl border bg-card shadow-xl',
            !reduced && !leaving && index > 0 && 'mk-pop',
            !reduced && leaving === 'approved' && 'mk-out-right',
            !reduced && leaving === 'rejected' && 'mk-out-left',
          )}
        >
          <header className="flex items-center gap-3 border-b px-5 py-4">
            <span className="flex size-10 items-center justify-center rounded-full bg-accent text-sm font-semibold">
              {draft.name
                .split(' ')
                .map((p) => p[0])
                .join('')}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{draft.name}</p>
              <p className="truncate text-xs text-muted-foreground">
                {draft.title} · {draft.company}
              </p>
            </div>
            <span className="rounded-full bg-brand/15 px-2 py-0.5 text-xs font-semibold text-brand-text">
              Tier {draft.tier}
            </span>
            <span className="tabular text-xs text-muted-foreground">
              {index + 1} / {DRAFTS.length}
            </span>
          </header>

          <div className="space-y-4 px-5 py-4">
            <p className="text-sm font-medium">{draft.subject}</p>
            <div className="space-y-2.5 text-sm leading-relaxed text-foreground/90">
              {draft.body.map((line, i) => (
                <p key={i}>
                  {(line as readonly Part[]).map((part, j) => (
                    <BodyPart key={j} part={part} />
                  ))}
                </p>
              ))}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="rounded-lg bg-muted/60 p-3">
                <p className="text-xs font-medium text-muted-foreground">Fact used</p>
                <p className="mt-1 text-xs">{draft.fact.text}</p>
                <p className="mt-1.5 inline-flex items-center gap-1 text-xs text-muted-foreground">
                  <Link2 className="size-3" aria-hidden /> {draft.fact.source}
                </p>
              </div>
              <ul className="space-y-1.5 rounded-lg bg-muted/60 p-3" aria-label="Lint checks">
                {draft.lint.map((item) => (
                  <li key={item.text} className="flex items-start gap-1.5 text-xs">
                    {item.ok ? (
                      <Check
                        className="mt-px size-3.5 shrink-0 text-success-text"
                        aria-label="Passed"
                      />
                    ) : (
                      <AlertTriangle
                        className="mt-px size-3.5 shrink-0 text-warning-text"
                        aria-label="Warning"
                      />
                    )}
                    {item.text}
                  </li>
                ))}
              </ul>
            </div>
          </div>

          <footer className="flex items-center gap-2 border-t px-5 py-3">
            <DemoButton onClick={() => decide('rejected')} shortcut="R" variant="outline">
              <X className="size-4" aria-hidden /> Reject
            </DemoButton>
            <DemoButton onClick={() => decide('approved')} shortcut="A" variant="brand">
              <Check className="size-4" aria-hidden /> Approve
            </DemoButton>
          </footer>
        </article>
      )}
    </div>
  );
}

function BodyPart({ part }: { part: Part }) {
  if (typeof part === 'string') return <>{part}</>;
  if ('warn' in part)
    return (
      <span className="rounded bg-warning/20 px-0.5 underline decoration-warning decoration-wavy underline-offset-4">
        {part.warn}
      </span>
    );
  return <mark className="rounded bg-brand/15 px-0.5 text-foreground">{part[0]}</mark>;
}

function DemoButton({
  onClick,
  shortcut,
  variant,
  children,
}: {
  onClick: () => void;
  shortcut: string;
  variant: 'outline' | 'brand';
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-keyshortcuts={shortcut}
      className={cn(
        'inline-flex h-11 items-center gap-1.5 rounded-full px-4 text-sm font-medium transition-[transform,background-color] duration-200 hover:-translate-y-px active:scale-[0.97] focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:h-10',
        variant === 'brand'
          ? 'ml-auto bg-brand text-zinc-950 hover:bg-brand/90'
          : 'border hover:bg-accent',
      )}
    >
      {children}
      <kbd className="ml-1 rounded border border-current/25 px-1 font-mono text-[0.625rem] opacity-70">
        {shortcut}
      </kbd>
    </button>
  );
}
