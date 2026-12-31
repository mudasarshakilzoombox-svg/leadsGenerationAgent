'use client';

import { MAILBOX_DAILY_LIMIT } from '@lga/contracts';
import { cn } from '@lga/ui/lib/utils';
import { Check, Send } from 'lucide-react';
import { useRef } from 'react';
import { useInView, useReducedMotion } from './motion';

// The 13 SendPolicy checks (SP-01 to SP-13, docs/architecture/07-email-infrastructure.md §4.1).
const CHECKS = [
  'Workspace in good standing',
  'Sending switched on',
  'Campaign and lead still active',
  'No reply from this person yet',
  'Address and domain not suppressed',
  'Address verified in the last 60 days',
  'Recipient country allows it',
  'Draft approved and unchanged since',
  'Footer has your address and privacy link',
  'Mailbox connected, under its cap, inside the window',
  'Monthly email allowance left',
  'Trial limits respected',
  'Launch approved when your team requires it',
] as const;

const STEP_MS = 110;

/** The checklist that runs before every send; it ticks through once when it scrolls into view. */
export function PolicyChecklist() {
  const ref = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const inView = useInView(ref, { once: true, threshold: 0.35 });
  const play = inView && !reduced;
  return (
    <div ref={ref} className="rounded-2xl border bg-card p-5 shadow-sm sm:p-6">
      <div className="flex items-center justify-between gap-3 border-b pb-4">
        <div className="min-w-0">
          <p className="text-sm font-medium">Pre-send check</p>
          <p className="truncate text-xs text-muted-foreground">
            Grace Lin · Step 1 · sam@routewise.example
          </p>
        </div>
        <span className="font-mono text-xs text-muted-foreground">09:42:07</span>
      </div>
      <ol className="mt-4 grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
        {CHECKS.map((check, i) => (
          <li key={check} className="flex items-start gap-2.5 text-sm">
            <span
              className={cn(
                'mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded-full bg-brand/15 text-brand-text',
                play && 'mk-pop',
              )}
              style={{ ['--mk-delay' as string]: `${i * STEP_MS}ms` }}
            >
              <Check className="size-3" aria-hidden strokeWidth={3} />
            </span>
            <span>
              <span className="sr-only">Passed: </span>
              {check}
            </span>
          </li>
        ))}
      </ol>
      <div
        className={cn(
          'mt-5 flex items-center gap-2 rounded-lg bg-brand/10 px-3 py-2.5 text-sm',
          play && 'mk-rise',
        )}
        style={{ ['--mk-delay' as string]: `${CHECKS.length * STEP_MS + 150}ms` }}
      >
        <Send className="size-4 shrink-0 text-brand-text" aria-hidden />
        <span>
          All {CHECKS.length} passed. Sent from <span className="font-medium">your mailbox</span>,
          with a one-click unsubscribe header.
        </span>
      </div>
    </div>
  );
}

// Demo send times for one mailbox's day (spaced, with jitter), as minutes after 09:00.
const SENDS = [4, 21, 47, 66, 93, 118, 141, 170, 192, 226, 251, 274, 309, 333, 362, 391, 418, 446];
const WINDOW_MIN = 8 * 60;
const RAMP = [5, 8, 11, 14, 17, 20, 23, 26, 29, 30];

/** One mailbox's day: send window, spacing, daily cap and ramp-up. */
export function SendDay() {
  const ref = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const inView = useInView(ref, { once: true, threshold: 0.35 });
  const play = inView && !reduced;
  const cap = MAILBOX_DAILY_LIMIT.default;
  return (
    <div ref={ref} className="grid grid-cols-1 gap-4">
      <div className="rounded-2xl border bg-card p-5 shadow-sm sm:p-6">
        <div className="flex items-baseline justify-between gap-3">
          <p className="text-sm font-medium">Send window</p>
          <p className="text-xs text-muted-foreground">Recipient&apos;s time zone, Mon–Fri</p>
        </div>
        <div className="relative mt-6 h-10" aria-hidden>
          <div className="absolute inset-x-0 top-1/2 h-px bg-border" />
          <div className="absolute inset-y-1 right-0 left-0 rounded-md bg-brand/[0.08] ring-1 ring-brand/20" />
          {SENDS.map((m, i) => (
            <span
              key={m}
              className={cn(
                'absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-brand ring-2 ring-card',
                play && 'mk-pop',
              )}
              style={{
                left: `${(m / WINDOW_MIN) * 100}%`,
                ['--mk-delay' as string]: `${200 + i * 70}ms`,
              }}
            />
          ))}
        </div>
        <div
          className="mt-2 flex justify-between font-mono text-[0.6875rem] text-muted-foreground"
          aria-hidden
        >
          <span>09:00</span>
          <span>13:00</span>
          <span>17:00</span>
        </div>
        <p className="mt-4 text-sm text-muted-foreground">
          Emails go out one at a time, minutes apart and never in a burst, only while your recipient
          is at work.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <div className="min-w-0 rounded-2xl border bg-card p-5 shadow-sm">
          <p className="text-sm font-medium">Daily cap</p>
          <p className="tabular mt-3 text-2xl font-semibold">
            {SENDS.length}
            <span className="text-base font-normal text-muted-foreground"> / {cap} today</span>
          </p>
          <div className="mt-3 h-2 overflow-hidden rounded-full bg-muted">
            <div
              className={cn('h-full rounded-full bg-brand', play && 'mk-grow-x')}
              style={{ width: `${(SENDS.length / cap) * 100}%`, ['--mk-delay' as string]: '300ms' }}
            />
          </div>
          <p className="mt-3 text-xs text-muted-foreground">
            {cap} a day by default, at most {MAILBOX_DAILY_LIMIT.hardMax}.
          </p>
        </div>
        <div className="min-w-0 rounded-2xl border bg-card p-5 shadow-sm">
          <p className="text-sm font-medium">New mailbox ramp-up</p>
          <div className="mt-3 flex h-[4.5rem] items-end gap-1" aria-hidden>
            {RAMP.map((n, i) => (
              <span
                key={i}
                className={cn('flex-1 rounded-t-sm bg-brand/70', play && 'mk-grow-y')}
                style={{
                  height: `${(n / cap) * 100}%`,
                  ['--mk-delay' as string]: `${300 + i * 60}ms`,
                }}
              />
            ))}
          </div>
          <p className="mt-3 text-xs text-muted-foreground">
            Starts at 5 a day and adds 3 a day until it reaches the cap.
          </p>
        </div>
      </div>
    </div>
  );
}
