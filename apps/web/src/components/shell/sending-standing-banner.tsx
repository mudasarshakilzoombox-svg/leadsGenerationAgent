'use client';

import { cn } from '@lga/ui/lib/utils';
import { OctagonAlert, ShieldAlert } from 'lucide-react';
import { useWorkspace } from '@/lib/workspace-context';

/**
 * Account standing (SA-02) and a platform sending stop (SA-03, ADR-0062). Shown to every member
 * so nobody wonders why emails stopped. GOOD with no stop shows nothing.
 */
const STANDING = {
  WARNING: {
    title: 'Your sending is under review.',
    effect: 'Campaigns keep sending. Keep bounces and unsubscribes low to stay in good standing.',
  },
  RESTRICTED: {
    title: 'Your sending is restricted.',
    effect:
      'You cannot launch or resume campaigns, and each mailbox sends at most half its daily limit.',
  },
  SUSPENDED: {
    title: 'Your sending is suspended.',
    effect:
      'Campaigns are paused and credit actions are off. Replies, unsubscribes and bounces keep working.',
  },
} as const;

export function SendingStandingBanner() {
  const { membership } = useWorkspace();
  const ws = membership.workspace;
  if (ws.status === 'PENDING_DELETION') return null;
  const standing = ws.sendingStanding && ws.sendingStanding !== 'GOOD' ? ws.sendingStanding : null;
  if (!standing && !ws.sendingPaused) return null;
  const severe = standing === 'SUSPENDED' || standing === 'RESTRICTED' || ws.sendingPaused;
  const Icon = severe ? OctagonAlert : ShieldAlert;
  return (
    <div
      role="status"
      className={cn(
        'border-b px-4 py-3 text-sm sm:px-6 lg:px-10',
        severe ? 'border-destructive/30 bg-destructive/5' : 'border-warning/30 bg-warning/10',
      )}
    >
      <p className="flex items-start gap-2">
        <Icon
          className={cn('mt-0.5 size-4 shrink-0', severe ? 'text-destructive' : 'text-warning')}
          aria-hidden
        />
        <span>
          {standing ? (
            <>
              <span className="font-medium">{STANDING[standing].title}</span>{' '}
              {STANDING[standing].effect}
              {ws.standingReason && <> Reason: {ws.standingReason}</>}
            </>
          ) : null}
          {ws.sendingPaused && (
            <>
              {standing && ' '}
              <span className="font-medium">Sending is paused by the platform.</span> No email goes
              out from this workspace until support lifts the pause. Your campaigns keep their
              place.
            </>
          )}
          {standing && ' The workspace Owner was emailed the details.'}
        </span>
      </p>
    </div>
  );
}
