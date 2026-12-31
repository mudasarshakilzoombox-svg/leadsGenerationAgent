'use client';

import { cn } from '@lga/ui/lib/utils';
import {
  BadgeCheck,
  Check,
  Clock3,
  Inbox,
  LayoutDashboard,
  Link2,
  Pause,
  Play,
  Send,
  Settings,
  Sparkles,
  Users,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useInView, usePageVisible, useReducedMotion } from './motion';

// Demo data only: invented people at `.example` companies, never real customers.
const LEADS = [
  {
    name: 'Priya Raman',
    title: 'Head of Operations',
    company: 'Harbourline',
    domain: 'harbourline.example',
    email: 'VALID',
    tier: 'A',
    score: 91,
    fact: 'opened a second cross-dock in Leeds in March',
    source: 'harbourline.example/news',
    hook: 'Two sites usually means two sets of route plans that drift apart.',
    time: '09:42',
  },
  {
    name: 'Tomás Herrera',
    title: 'VP Supply Chain',
    company: 'Cobalt Parcel',
    domain: 'cobaltparcel.example',
    email: 'VALID',
    tier: 'A',
    score: 86,
    fact: 'is hiring twelve shift leads for the new hub',
    source: 'cobaltparcel.example/careers',
    hook: 'New shift leads ramp faster when the routes are already planned for them.',
    time: '09:51',
  },
  {
    name: 'Hannah Okafor',
    title: 'Operations Director',
    company: 'Fernway Foods',
    domain: 'fernway.example',
    email: 'CATCH_ALL',
    tier: 'B',
    score: 74,
    fact: 'launched next-day delivery across Scotland',
    source: 'fernway.example/blog',
    hook: 'Next-day promises get tight once rural drops join the same vans.',
    time: '10:03',
  },
  {
    name: 'Lukas Weber',
    title: 'COO',
    company: 'Brightmile',
    domain: 'brightmile.example',
    email: 'VALID',
    tier: 'B',
    score: 68,
    fact: 'moved fulfilment to a partner warehouse this year',
    source: 'brightmile.example/about',
    hook: 'Handing over fulfilment often leaves delivery planning in a spreadsheet.',
    time: '10:12',
  },
  {
    name: 'Aiko Tanaka',
    title: 'Logistics Manager',
    company: 'Meridian Home',
    domain: 'meridianhome.example',
    email: 'VALID',
    tier: 'A',
    score: 82,
    fact: 'added same-day returns in London',
    source: 'meridianhome.example/press',
    hook: 'Returns on the same vans as deliveries change every route by the hour.',
    time: '10:26',
  },
] as const;

const PHASES = 4; // writing → fact checked → approved → scheduled
const HOLD = 2; // ticks with the whole list scheduled before starting again
const TICK_MS = 950;
const CYCLE = LEADS.length * PHASES + HOLD;

type RowStatus = 'draft' | 'review' | 'approved' | 'scheduled';

function frame(tick: number) {
  const step = tick % CYCLE;
  if (step >= LEADS.length * PHASES) return { lead: LEADS.length - 1, phase: 3, allDone: true };
  return { lead: Math.floor(step / PHASES), phase: step % PHASES, allDone: false };
}

function rowStatus(i: number, lead: number, phase: number, allDone: boolean): RowStatus {
  if (allDone || i < lead) return 'scheduled';
  if (i > lead) return 'draft';
  return phase <= 1 ? 'review' : phase === 2 ? 'approved' : 'scheduled';
}

/** The landing page's hero: the review-and-send screen working through a short lead list. */
export function HeroDemo() {
  const ref = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const visible = usePageVisible();
  const inView = useInView(ref, { threshold: 0.15 });
  const [paused, setPaused] = useState(false);
  // Rest frame: the first lead's draft written, its fact checked.
  const [tick, setTick] = useState(1);
  const playing = !reduced && !paused && inView && visible;

  useEffect(() => {
    if (!playing) return;
    const id = window.setInterval(() => setTick((t) => t + 1), TICK_MS);
    return () => window.clearInterval(id);
  }, [playing]);

  const { lead, phase, allDone } = frame(tick);
  const current = LEADS[lead]!;

  return (
    <div ref={ref} className="relative">
      <p className="sr-only">
        Product demo: each lead gets a first email that cites a fact from their company&apos;s
        website. You approve it, and it is scheduled from your own mailbox.
      </p>
      <div className="overflow-hidden rounded-2xl border bg-card/80 shadow-[0_40px_120px_-40px] shadow-black/80 ring-1 ring-white/5 backdrop-blur">
        {/* Window bar */}
        <div className="flex h-11 items-center gap-3 border-b px-4">
          <div className="flex gap-1.5" aria-hidden>
            <span className="size-2.5 rounded-full bg-white/15" />
            <span className="size-2.5 rounded-full bg-white/15" />
            <span className="size-2.5 rounded-full bg-white/15" />
          </div>
          <p className="min-w-0 truncate text-xs text-muted-foreground" aria-hidden>
            Routewise <span className="px-1 opacity-60">/</span> Campaigns{' '}
            <span className="px-1 opacity-60">/</span>
            <span className="text-foreground">UK operations leaders</span>
          </p>
          <span
            className="ml-auto hidden items-center gap-1.5 rounded-full border px-2 py-0.5 text-[0.6875rem] text-muted-foreground sm:inline-flex"
            aria-hidden
          >
            <span className={cn('size-1.5 rounded-full bg-brand', playing && 'animate-pulse')} />
            Review queue
          </span>
          {!reduced && (
            <button
              type="button"
              onClick={() => setPaused((p) => !p)}
              aria-pressed={paused}
              aria-label={paused ? 'Play the demo' : 'Pause the demo'}
              className="-mr-2 inline-flex size-11 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:size-8"
            >
              {paused ? (
                <Play className="size-3.5" aria-hidden />
              ) : (
                <Pause className="size-3.5" aria-hidden />
              )}
            </button>
          )}
        </div>

        <div className="flex" aria-hidden>
          {/* App rail */}
          <div className="hidden w-14 shrink-0 flex-col items-center gap-1 border-r py-3 md:flex">
            {[LayoutDashboard, Users, Send, Inbox, Settings].map((Icon, i) => (
              <span
                key={i}
                className={cn(
                  'flex size-9 items-center justify-center rounded-lg text-muted-foreground',
                  i === 2 && 'bg-accent text-foreground',
                )}
              >
                <Icon className="size-4" />
              </span>
            ))}
          </div>

          <div className="grid grid-cols-1 min-w-0 flex-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]">
            {/* Lead list */}
            <div className="min-w-0 border-b lg:border-r lg:border-b-0">
              <div className="grid grid-cols-3 border-b text-left sm:grid-cols-4">
                {[
                  ['Leads', '248'],
                  ['Verified', '231'],
                  [
                    'Approved',
                    String(
                      36 +
                        LEADS.filter(
                          (_, i) =>
                            rowStatus(i, lead, phase, allDone) !== 'draft' &&
                            rowStatus(i, lead, phase, allDone) !== 'review',
                        ).length,
                    ),
                  ],
                  ['Sent today', '18 / 30'],
                ].map(([label, value], i) => (
                  <div
                    key={label}
                    className={cn('px-4 py-3', i === 3 && 'hidden sm:block', i > 0 && 'border-l')}
                  >
                    <p className="text-[0.6875rem] text-muted-foreground">{label}</p>
                    <p className="tabular mt-0.5 text-sm font-semibold">{value}</p>
                  </div>
                ))}
              </div>
              <ul className="divide-y">
                {LEADS.map((l, i) => {
                  const status = rowStatus(i, lead, phase, allDone);
                  const isActive = i === lead && !allDone;
                  return (
                    <li
                      key={l.name}
                      className={cn(
                        'relative flex items-center gap-3 px-4 py-2.5 transition-colors duration-500',
                        isActive && 'bg-brand/[0.07]',
                      )}
                    >
                      <span
                        className={cn(
                          'absolute inset-y-0 left-0 w-0.5 bg-brand transition-opacity duration-500',
                          isActive ? 'opacity-100' : 'opacity-0',
                        )}
                      />
                      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-accent text-[0.6875rem] font-semibold">
                        {l.name
                          .split(' ')
                          .map((p) => p[0])
                          .join('')}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[0.8125rem] font-medium">{l.name}</p>
                        <p className="truncate text-[0.6875rem] text-muted-foreground">
                          {l.title} · {l.company}
                        </p>
                      </div>
                      <span
                        className={cn(
                          'hidden shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[0.625rem] font-medium sm:inline-flex',
                          l.email === 'VALID'
                            ? 'bg-success/15 text-success-text'
                            : 'bg-warning/15 text-warning-text',
                        )}
                      >
                        <BadgeCheck className="size-3" />
                        {l.email === 'VALID' ? 'Valid' : 'Catch-all'}
                      </span>
                      <span className="tabular hidden w-11 shrink-0 text-right text-[0.6875rem] text-muted-foreground xl:block">
                        <span className="font-semibold text-foreground">{l.tier}</span> {l.score}
                      </span>
                      <StatusPill status={status} time={l.time} />
                    </li>
                  );
                })}
              </ul>
            </div>

            {/* Draft panel */}
            <div className="min-w-0 p-4 sm:p-5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[0.6875rem] font-medium tracking-wide text-muted-foreground uppercase">
                  Step 1 · New thread
                </p>
                <span className="inline-flex items-center gap-1 text-[0.6875rem] text-muted-foreground">
                  <Sparkles className="size-3 text-brand" /> AI draft
                </span>
              </div>
              <div key={lead} className="mt-3 space-y-3">
                <div className="space-y-1 text-[0.75rem]">
                  <p className="truncate text-muted-foreground">
                    To{' '}
                    <span className="text-foreground">
                      {current.name.split(' ')[0]!.toLowerCase()}@{current.domain}
                    </span>
                  </p>
                  <p className="truncate font-medium">
                    Routes for {current.company}&apos;s new setup
                  </p>
                </div>
                <div className="space-y-2 rounded-lg border bg-background/60 p-3 text-[12.5px] leading-relaxed">
                  <p className={cn(!reduced && phase === 0 && !allDone && 'mk-reveal-x')}>
                    Hi {current.name.split(' ')[0]}, I saw that {current.company}{' '}
                    <mark
                      className={cn(
                        'rounded bg-brand/15 px-0.5 text-foreground transition-shadow',
                        phase >= 1 && 'ring-1 ring-brand/60',
                        !reduced && phase === 1 && 'mk-ring',
                      )}
                    >
                      {current.fact}
                    </mark>
                    .
                  </p>
                  <p
                    className={cn(!reduced && phase === 0 && !allDone && 'mk-reveal-x')}
                    style={{ ['--mk-delay' as string]: '250ms' }}
                  >
                    {current.hook} Routewise plans every van from one screen.
                  </p>
                  <p
                    className={cn(!reduced && phase === 0 && !allDone && 'mk-reveal-x')}
                    style={{ ['--mk-delay' as string]: '500ms' }}
                  >
                    Worth a 15-minute look next week?
                  </p>
                </div>
                <div
                  className={cn(
                    'flex items-center gap-2 rounded-md border border-dashed px-2.5 py-1.5 text-[0.6875rem] text-muted-foreground transition-opacity duration-500',
                    phase >= 1 || allDone ? 'opacity-100' : 'opacity-40',
                  )}
                >
                  <Link2 className="size-3 shrink-0 text-brand" />
                  <span className="truncate">Source: {current.source}</span>
                  <Check className="ml-auto size-3.5 shrink-0 text-brand" />
                </div>
                <div className="flex items-center gap-2 pt-1">
                  <span
                    className={cn(
                      'inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-[0.75rem] font-medium transition-colors duration-300',
                      phase >= 2 || allDone
                        ? 'bg-brand text-zinc-950'
                        : 'bg-foreground text-background',
                      !reduced && phase === 2 && !allDone && 'mk-press',
                    )}
                  >
                    <Check className="size-3.5" />
                    {phase >= 2 || allDone ? 'Approved' : 'Approve'}
                    <kbd className="ml-1 rounded border border-current/30 px-1 font-mono text-[0.625rem] opacity-70">
                      A
                    </kbd>
                  </span>
                  <span className="inline-flex h-8 items-center rounded-md border px-3 text-[0.75rem]">
                    Edit
                  </span>
                  <span className="ml-auto text-[0.6875rem] text-muted-foreground">
                    Lint passed
                  </span>
                </div>
                <div
                  className={cn(
                    'flex items-center gap-2 rounded-lg bg-brand/10 px-3 py-2 text-[0.75rem] transition-all duration-500',
                    phase === 3 || allDone
                      ? 'translate-y-0 opacity-100'
                      : 'translate-y-1 opacity-0',
                  )}
                >
                  <Clock3 className="size-3.5 shrink-0 text-brand" />
                  <span className="truncate">
                    Scheduled {current.time} from{' '}
                    <span className="font-medium">sam@routewise.example</span>
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function StatusPill({ status, time }: { status: RowStatus; time: string }) {
  const styles: Record<RowStatus, string> = {
    draft: 'border text-muted-foreground',
    review: 'border border-brand/50 text-foreground',
    approved: 'bg-brand/20 text-foreground',
    scheduled: 'bg-foreground/[0.07] text-foreground',
  };
  const label: Record<RowStatus, string> = {
    draft: 'Draft ready',
    review: 'Reviewing',
    approved: 'Approved',
    scheduled: time,
  };
  return (
    <span
      className={cn(
        'inline-flex h-6 w-[5.5rem] shrink-0 items-center justify-center gap-1 rounded-full text-[10.5px] font-medium transition-all duration-500',
        styles[status],
      )}
    >
      {status === 'scheduled' && <Clock3 className="size-3" />}
      {status === 'approved' && <Check className="size-3" />}
      {label[status]}
    </span>
  );
}
