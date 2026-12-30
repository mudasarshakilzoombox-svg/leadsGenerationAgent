import type { PlanChoice, SUBSCRIPTION_STATUSES } from '@lga/contracts';

// The subscription state machine (10-billing §4, BIL-01, BIL-05, BIL-06, ADR-0069), pure. Its
// input is always what the provider answers when asked, never the content of an event.

export type SubscriptionStatusKey = (typeof SUBSCRIPTION_STATUSES)[number];
export type BillingWorkspaceStatus =
  'TRIALING' | 'ACTIVE' | 'PAST_DUE' | 'READ_ONLY' | 'PENDING_DELETION' | 'CLOSED';
export type ReadOnlyReasonKey = 'TRIAL_ENDED' | 'CANCELED';

/** Sending and credits keep working this long after a failed payment. */
export const GRACE_DAYS = 7;
const DAY = 86_400_000;

export interface WorkspaceBilling {
  status: BillingWorkspaceStatus;
  /** Set while PENDING_DELETION: what a restore goes back to. */
  statusBeforeDeletion: BillingWorkspaceStatus | null;
  planKey: string;
  readOnlySince: Date | null;
  readOnlyReason: ReadOnlyReasonKey | null;
}

export interface StoredSubscription extends PlanChoice {
  externalId: string | null;
  status: SubscriptionStatusKey;
  gracePeriodEndsAt: Date | null;
}

export interface ConfirmedSubscription extends PlanChoice {
  externalId: string;
  status: SubscriptionStatusKey;
  periodEnd: Date;
  /** When a canceled subscription ended. */
  endedAt: Date | null;
}

export type BillingEvent = 'PAYMENT_FAILED' | 'RECOVERED' | 'ENDED' | 'PLAN_CHANGED' | 'STARTED';

export type SubscriptionDecision =
  /** Not for this workspace any more (an old subscription), or never paid. */
  | { action: 'IGNORE' }
  /** A second running subscription: cancel it, the first one counts. */
  | { action: 'DUPLICATE' }
  | {
      action: 'APPLY';
      gracePeriodEndsAt: Date | null;
      workspace: WorkspaceBilling;
      events: BillingEvent[];
    };

const RUNNING: ReadonlySet<SubscriptionStatusKey> = new Set(['ACTIVE', 'PAST_DUE', 'UNPAID']);

export function decideSubscription(
  ws: WorkspaceBilling,
  stored: StoredSubscription | null,
  incoming: ConfirmedSubscription,
  now: Date,
): SubscriptionDecision {
  if (ws.status === 'CLOSED') return { action: 'IGNORE' };
  const same = stored?.externalId === incoming.externalId;
  if (!same) {
    // An old subscription's late events, or a checkout whose first payment never succeeded.
    if (!RUNNING.has(incoming.status)) return { action: 'IGNORE' };
    if (stored && RUNNING.has(stored.status)) return { action: 'DUPLICATE' };
  } else if (incoming.status === 'INCOMPLETE') {
    return { action: 'IGNORE' };
  }

  const before = same ? stored : null;
  const events: BillingEvent[] = [];
  let status: BillingWorkspaceStatus;
  let gracePeriodEndsAt: Date | null = null;
  if (incoming.status === 'ACTIVE') {
    status = 'ACTIVE';
    if (!before || before.status === 'CANCELED') events.push('STARTED');
    else if (before.status !== 'ACTIVE') events.push('RECOVERED');
  } else if (incoming.status === 'CANCELED') {
    status = 'READ_ONLY';
    if (before?.status !== 'CANCELED') events.push('ENDED');
  } else {
    status = 'PAST_DUE';
    const already = before && before.status !== 'ACTIVE' && before.status !== 'CANCELED';
    gracePeriodEndsAt =
      (already ? before.gracePeriodEndsAt : null) ?? new Date(now.getTime() + GRACE_DAYS * DAY);
    if (!already) events.push('PAYMENT_FAILED');
  }
  if (
    before &&
    status !== 'READ_ONLY' &&
    (before.planKey !== incoming.planKey ||
      before.interval !== incoming.interval ||
      before.extraSeats !== incoming.extraSeats ||
      before.extraMailboxes !== incoming.extraMailboxes)
  ) {
    events.push('PLAN_CHANGED');
  }

  const readOnly = status === 'READ_ONLY';
  const wasCanceled = ws.readOnlyReason === 'CANCELED' ? ws.readOnlySince : null;
  const deleting = ws.status === 'PENDING_DELETION';
  return {
    action: 'APPLY',
    gracePeriodEndsAt,
    events,
    workspace: {
      // A deletion in progress stays; a restore then goes back to the paid state.
      status: deleting ? 'PENDING_DELETION' : status,
      statusBeforeDeletion: deleting ? status : null,
      planKey: incoming.planKey,
      readOnlySince: readOnly ? (wasCanceled ?? incoming.endedAt ?? now) : null,
      readOnlyReason: readOnly ? 'CANCELED' : null,
    },
  };
}

/**
 * True when the workspace may not send or spend because it is not paid (SP-01, 10-billing §4):
 * read-only, or past due with the grace period over. No recorded grace counts as over.
 */
export function paymentBlocks(
  status: string,
  gracePeriodEndsAt: Date | null | undefined,
  now: Date,
): boolean {
  if (status === 'READ_ONLY') return true;
  return status === 'PAST_DUE' && (!gracePeriodEndsAt || gracePeriodEndsAt <= now);
}

/** Days after a workspace became read-only on which its Owner is told (owner decision 2). */
export const READ_ONLY_NOTICE_DAYS: Record<ReadOnlyReasonKey, readonly number[]> = {
  TRIAL_ENDED: [0, 14, 25],
  CANCELED: [0, 30],
};

/** The latest notice due by `now`, so a worker that was down never sends a pile of them. */
export function readOnlyNoticeDay(
  reason: ReadOnlyReasonKey,
  since: Date,
  now: Date,
): number | null {
  const age = (now.getTime() - since.getTime()) / DAY;
  return READ_ONLY_NOTICE_DAYS[reason].filter((d) => d <= age).at(-1) ?? null;
}

/** Replies are still read this long after a workspace became read-only (10-billing §4). */
export const READ_ONLY_SYNC_DAYS = 14;
