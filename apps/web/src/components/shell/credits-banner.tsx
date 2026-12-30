'use client';

import { Button } from '@lga/ui/components/button';
import { cn } from '@lga/ui/lib/utils';
import { Coins, X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useCreditBalance } from '@/features/billing-credits';
import { useCan, useWorkspace } from '@/lib/workspace-context';

/**
 * PRD BIL-03 AC4 (P2.2, in-app part; the email arrives with Phase 5 billing): at 80% used the
 * Owner sees a warning; at 0 the Owner and Admins see that credit actions are paused while the
 * essential functions keep working. The low warning can be dismissed for the browser session.
 */
const DISMISS_KEY = 'lga.credits-low-dismissed';

export function CreditsBanner() {
  const { membership, href } = useWorkspace();
  const isOwner = useCan('billing.manage');
  const isAdmin = useCan('workspace.settings');
  const { data } = useCreditBalance();
  const [dismissed, setDismissed] = useState(true);
  const dismissKey = `${DISMISS_KEY}:${membership.workspace.id}`;

  useEffect(() => {
    // Restoring a per-viewer preference after mount (storage is not available during SSR).
    let stored = false;
    try {
      stored = window.sessionStorage.getItem(dismissKey) === '1';
    } catch {
      /* storage blocked: the warning shows */
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDismissed(stored);
  }, [dismissKey]);

  // Read-only and past due have their own banner, which says what to do first.
  if (!data || !['TRIALING', 'ACTIVE'].includes(membership.workspace.status)) return null;
  const empty = data.level === 'empty';
  if (data.level === 'ok' || (empty ? !isAdmin : !isOwner) || (!empty && dismissed)) return null;

  return (
    <div
      role="status"
      className={cn(
        'flex flex-col gap-3 border-b px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-10',
        empty ? 'border-destructive/30 bg-destructive/5' : 'border-warning/30 bg-warning/10',
      )}
    >
      <p className="flex items-start gap-2">
        <Coins
          className={cn('mt-0.5 size-4 shrink-0', empty ? 'text-destructive' : 'text-warning')}
          aria-hidden
        />
        <span>
          {empty
            ? "You're out of credits. Verification, AI drafts and research are paused; replies, classification, unsubscribes and bounces keep working."
            : `${data.usedPercent}% of your credits are used (${data.available.toLocaleString('en-US', { maximumFractionDigits: 1 })} left).`}
        </span>
      </p>
      <div className="flex shrink-0 items-center gap-2">
        <Button asChild size="sm" variant="outline" className="min-h-11 sm:min-h-9">
          {isOwner && membership.workspace.status === 'ACTIVE' ? (
            <Link href={href('billing#credits')}>Buy credits</Link>
          ) : isOwner && membership.workspace.status === 'TRIALING' ? (
            <Link href={href('billing#plans')}>Choose a plan</Link>
          ) : (
            <Link href={href('billing')}>View credits</Link>
          )}
        </Button>
        {!empty && (
          <Button
            size="icon"
            variant="ghost"
            className="size-11 sm:size-9"
            aria-label="Dismiss credits warning"
            onClick={() => {
              setDismissed(true);
              try {
                window.sessionStorage.setItem(dismissKey, '1');
              } catch {
                // Storage can be unavailable (private mode): dismissing still works for this view.
              }
            }}
          >
            <X className="size-4" aria-hidden />
          </Button>
        )}
      </div>
    </div>
  );
}
