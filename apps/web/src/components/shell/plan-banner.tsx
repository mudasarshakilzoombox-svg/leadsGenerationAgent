'use client';

import { useLocalDates } from '@/components/local-time';
import { formatDate } from '@/lib/format';
import type { MembershipSummary } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { cn } from '@lga/ui/lib/utils';
import { CreditCard } from 'lucide-react';
import Link from 'next/link';

import { useCan, useWorkspace } from '@/lib/workspace-context';

const DAY = 86_400_000;
/** The trial's end is shown to everyone who can act on it this many days ahead. */
const TRIAL_WARNING_DAYS = 3;

/** Started days left: "1 day" until the very end, 0 only once it is over. */
export function trialDaysLeft(
  trialEndsAt: string | null | undefined,
  now = Date.now(),
): number | null {
  if (!trialEndsAt) return null;
  return Math.max(0, Math.ceil((new Date(trialEndsAt).getTime() - now) / DAY));
}

interface Message {
  severe: boolean;
  title: string;
  effect: string;
  action: string;
  path: string;
}

export function planMessage(
  ws: MembershipSummary['workspace'],
  now = Date.now(),
  localDate: (iso: string | null | undefined) => string = formatDate,
): Message | null {
  if (ws.status === 'READ_ONLY') {
    return {
      severe: true,
      title: ws.readOnlyReason === 'CANCELED' ? 'Your plan has ended.' : 'Your trial has ended.',
      effect:
        'You can view and export everything. Sending, credits and changes are off until a plan is chosen.',
      action: 'Choose a plan',
      path: 'billing#plans',
    };
  }
  if (ws.status === 'PAST_DUE') {
    const end = ws.gracePeriodEndsAt;
    return !end || new Date(end).getTime() <= now
      ? {
          severe: true,
          title: 'Campaigns are paused: a payment is open.',
          effect:
            'They continue by themselves once it is paid. Replies and unsubscribes keep working.',
          action: 'Pay now',
          path: 'billing',
        }
      : {
          severe: false,
          title: 'The last payment failed.',
          effect: `Everything works until ${localDate(end)}. After that, campaigns and credits pause.`,
          action: 'Fix the payment',
          path: 'billing',
        };
  }
  if (ws.status === 'TRIALING') {
    const left = trialDaysLeft(ws.trialEndsAt, now);
    if (left === null || left > TRIAL_WARNING_DAYS) return null;
    return {
      severe: false,
      title: `Your trial ends on ${localDate(ws.trialEndsAt)}.`,
      effect: 'Choose a plan to keep sending.',
      action: 'Choose a plan',
      path: 'billing#plans',
    };
  }
  return null;
}

/** Trial, payment and plan state for every member (BIL-05, BIL-06, ADR-0069). */
export function PlanBanner() {
  const { localDate } = useLocalDates();
  const { membership, href } = useWorkspace();
  const isOwner = useCan('billing.manage');
  const message = planMessage(membership.workspace, undefined, localDate);
  if (!message) return null;
  // Only the Owner can act on the coming end of the trial.
  if (membership.workspace.status === 'TRIALING' && !isOwner) return null;
  const { severe } = message;
  return (
    <div
      role="status"
      className={cn(
        'flex flex-col gap-3 border-b px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-10',
        severe ? 'border-destructive/30 bg-destructive/5' : 'border-warning/30 bg-warning/10',
      )}
    >
      <p className="flex items-start gap-2">
        <CreditCard
          className={cn('mt-0.5 size-4 shrink-0', severe ? 'text-destructive' : 'text-warning')}
          aria-hidden
        />
        <span>
          <span className="font-medium">{message.title}</span> {message.effect}
          {!isOwner && ' Ask the workspace Owner.'}
        </span>
      </p>
      {isOwner && (
        <Button asChild size="sm" variant="outline" className="min-h-11 shrink-0 sm:min-h-9">
          <Link href={href(message.path)}>{message.action}</Link>
        </Button>
      )}
    </div>
  );
}
