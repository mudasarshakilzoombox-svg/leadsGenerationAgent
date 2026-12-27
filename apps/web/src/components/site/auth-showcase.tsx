'use client';

import { cn } from '@lga/ui/lib/utils';
import { BadgeCheck, Check, Clock3, Globe, Pause, Play, Send, Sparkles } from 'lucide-react';
import { type ReactNode, useEffect, useState } from 'react';
import { usePageVisible, useReducedMotion } from './motion';

const CYCLE_MS = 3600;

// Demo content at `.example` domains only.
const CARDS: Array<{ label: string; title: string; body: ReactNode }> = [
  {
    label: 'Website analysed',
    title: 'routewise.example',
    body: (
      <>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Globe className="size-3.5" /> 25 pages read · 0 credits
        </div>
        <div className="mt-4 space-y-2 text-sm">
          <p>
            <span className="text-muted-foreground">Sells</span> route planning for delivery fleets
          </p>
          <p>
            <span className="text-muted-foreground">To</span> operations and logistics leaders
          </p>
        </div>
        <div className="mt-4 flex flex-wrap gap-1.5">
          {['Logistics', 'Wholesale', '50–500 staff', 'UK · IE · NL'].map((c) => (
            <span key={c} className="rounded-full border px-2.5 py-0.5 text-xs">
              {c}
            </span>
          ))}
        </div>
      </>
    ),
  },
  {
    label: 'Leads verified',
    title: 'UK operations leaders',
    body: (
      <ul className="space-y-2">
        {[
          ['Priya Raman', 'Harbourline', 'A'],
          ['Tomás Herrera', 'Cobalt Parcel', 'A'],
          ['Hannah Okafor', 'Fernway Foods', 'B'],
        ].map(([name, company, tier]) => (
          <li key={name} className="flex items-center gap-3 rounded-lg border px-3 py-2 text-sm">
            <span className="min-w-0 flex-1 truncate">
              {name} <span className="text-muted-foreground">· {company}</span>
            </span>
            <span className="inline-flex items-center gap-1 rounded-full bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success-text">
              <BadgeCheck className="size-3" /> Valid
            </span>
            <span className="w-3 text-xs font-semibold">{tier}</span>
          </li>
        ))}
      </ul>
    ),
  },
  {
    label: 'Draft approved',
    title: 'Routes for Harbourline’s new setup',
    body: (
      <>
        <p className="text-sm leading-relaxed text-muted-foreground">
          Hi Priya, I saw that Harbourline{' '}
          <mark className="rounded bg-brand/20 px-0.5 text-foreground">
            opened a second cross-dock in Leeds
          </mark>
          . Two sites usually means two sets of route plans…
        </p>
        <div className="mt-4 flex items-center gap-2">
          <span className="inline-flex h-8 items-center gap-1.5 rounded-full bg-brand px-3 text-xs font-medium text-zinc-950">
            <Check className="size-3.5" /> Approved
          </span>
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <Sparkles className="size-3 text-brand" /> Fact from harbourline.example/news
          </span>
        </div>
      </>
    ),
  },
  {
    label: 'Sent from your mailbox',
    title: 'Step 1 to Priya Raman',
    body: (
      <>
        <div className="flex items-center gap-2 text-sm">
          <Clock3 className="size-4 text-brand" /> Tue 09:42, her time
        </div>
        <div className="mt-2 flex items-center gap-2 text-sm">
          <Send className="size-4 text-brand" /> from sam@routewise.example
        </div>
        <div className="mt-4 h-1.5 overflow-hidden rounded-full bg-white/10">
          <div className="h-full w-full rounded-full bg-brand" />
        </div>
        <p className="mt-2 text-xs text-muted-foreground">13 of 13 pre-send checks passed</p>
      </>
    ),
  },
];

/** Dark panel beside sign-in and sign-up: the product's flow as a slowly cycling card stack. */
export function AuthShowcase() {
  const reduced = useReducedMotion();
  const visible = usePageVisible();
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const playing = !reduced && !paused && !hovered && visible;

  useEffect(() => {
    if (!playing) return;
    const id = window.setTimeout(() => setIndex((i) => (i + 1) % CARDS.length), CYCLE_MS);
    return () => window.clearTimeout(id);
  }, [playing, index]);

  return (
    <div
      className="flex w-full max-w-md flex-col"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <div className="relative h-72" aria-hidden>
        {CARDS.map((card, i) => {
          const offset = (i - index + CARDS.length) % CARDS.length;
          return (
            <div
              key={card.label}
              className={cn(
                'absolute inset-x-0 top-0 rounded-2xl border bg-card p-6 shadow-2xl shadow-black/40 transition-[transform,opacity] duration-700 ease-[cubic-bezier(0.2,0.8,0.2,1)]',
                offset === 0 ? 'z-30' : offset === 1 ? 'z-20' : offset === 2 ? 'z-10' : 'z-0',
              )}
              style={{
                transform:
                  offset === CARDS.length - 1
                    ? 'translateY(-24px) scale(1.02)'
                    : `translateY(${offset * 18}px) scale(${1 - offset * 0.05})`,
                opacity: offset === CARDS.length - 1 ? 0 : 1 - offset * 0.3,
              }}
            >
              <div className={cn('transition-opacity duration-500', offset !== 0 && 'opacity-0')}>
                <p className="flex items-center gap-2 text-xs font-medium text-brand">
                  <span className="size-1.5 rounded-full bg-brand" />
                  {card.label}
                </p>
                <p className="mt-2 truncate text-base font-semibold">{card.title}</p>
                <div className="mt-4">{card.body}</div>
              </div>
            </div>
          );
        })}
      </div>

      <div className="mt-10 flex items-center gap-3">
        <div className="flex flex-1 gap-2">
          {CARDS.map((card, i) => (
            <button
              key={card.label}
              type="button"
              onClick={() => setIndex(i)}
              aria-label={`Show step ${i + 1}: ${card.label}`}
              aria-current={i === index ? 'step' : undefined}
              className="group flex h-11 flex-1 items-center focus-visible:outline-none"
            >
              <span className="relative h-1 w-full overflow-hidden rounded-full bg-white/15 group-focus-visible:ring-[3px] group-focus-visible:ring-ring/50">
                {i === index && (
                  <span
                    key={`${index}-${playing}`}
                    className={cn('absolute inset-0 rounded-full bg-brand', playing && 'mk-grow-x')}
                    style={{
                      animationDuration: `${CYCLE_MS}ms`,
                      animationTimingFunction: 'linear',
                    }}
                  />
                )}
                {i < index && <span className="absolute inset-0 rounded-full bg-white/40" />}
              </span>
            </button>
          ))}
        </div>
        {!reduced && (
          <button
            type="button"
            onClick={() => setPaused((p) => !p)}
            aria-pressed={paused}
            aria-label={paused ? 'Play the animation' : 'Pause the animation'}
            className="inline-flex size-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-white/10 hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            {paused ? (
              <Play className="size-4" aria-hidden />
            ) : (
              <Pause className="size-4" aria-hidden />
            )}
          </button>
        )}
      </div>
      <p className="sr-only" aria-live="polite">
        Step {index + 1} of {CARDS.length}: {CARDS[index]!.label}
      </p>
    </div>
  );
}
