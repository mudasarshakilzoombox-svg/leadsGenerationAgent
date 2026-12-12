// Data subject request workflow (PRD CMP-04, ADR-0059). Pure: no I/O.
import {
  DSAR_DUE_DAYS,
  DSAR_RECEIVED_MAX_AGE_DAYS,
  type DsarStatus,
  type SuppressionReason,
} from '@lga/contracts';

/**
 * - `wait_for_identity`: the handler asked the person to prove who they are.
 * - `confirm_identity`: the handler checked the request comes from the person.
 * - `complete`: the action ran (export downloaded, data erased, person suppressed).
 * - `reject`: refused, with a reason (identity not proven, not our data, ...).
 */
export type DsarEvent = 'wait_for_identity' | 'confirm_identity' | 'complete' | 'reject';

const TRANSITIONS: Record<DsarStatus, Partial<Record<DsarEvent, DsarStatus>>> = {
  RECEIVED: { wait_for_identity: 'VERIFYING', confirm_identity: 'IN_PROGRESS', reject: 'REJECTED' },
  VERIFYING: { confirm_identity: 'IN_PROGRESS', reject: 'REJECTED' },
  IN_PROGRESS: { complete: 'COMPLETED', reject: 'REJECTED' },
  COMPLETED: {},
  REJECTED: {},
};

/** The next status, or null when the event is not allowed in `status`. */
export function dsarTransition(status: DsarStatus, event: DsarEvent): DsarStatus | null {
  return TRANSITIONS[status][event] ?? null;
}

const DAY_MS = 86_400_000;

/** CMP-04 AC3: due 30 days after the request was received. */
export function dsarDueAt(receivedAt: Date): Date {
  return new Date(receivedAt.getTime() + DSAR_DUE_DAYS * DAY_MS);
}

/**
 * A request is logged when it is read, which can be after it arrived by email: the received date
 * may be up to 30 days back (the due date counts from it) and never in the future. One minute of
 * clock skew between the browser and the server is allowed.
 */
export function isAllowedReceivedAt(receivedAt: Date, now: Date): boolean {
  const t = receivedAt.getTime();
  return t <= now.getTime() + 60_000 && t >= now.getTime() - DSAR_RECEIVED_MAX_AGE_DAYS * DAY_MS;
}

/**
 * How strongly a suppression records the person's own wish (ADR-0059, ADR-0062): an erasure
 * outranks an objection, an unsubscribe or a complaint, which outrank every other reason. A write
 * never replaces a stronger reason, so an unsubscribe upgrades a manual or bounce entry to one
 * that cannot be removed, and nothing downgrades it.
 */
export function suppressionStrength(reason: SuppressionReason): number {
  if (reason === 'ERASURE_REQUEST') return 2;
  if (reason === 'OBJECTION' || reason === 'UNSUBSCRIBED' || reason === 'COMPLAINT') return 1;
  return 0;
}
