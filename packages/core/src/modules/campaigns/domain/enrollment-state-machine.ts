import type { RecipientStatus } from '@lga/contracts';

/**
 * Enrollment (campaign recipient) lifecycle (ARCHITECTURE §7.5, ADR-0057). P3.2 only creates
 * PENDING rows and deletes untouched ones from editable campaigns; the scheduler (P3.4) and
 * compliance part 2 (P3.5) drive the rest through this table.
 */
export type EnrollmentEvent =
  /** Campaign launched and the per-lead checks passed. */
  | { type: 'ACTIVATE' }
  /** A step went out; `last` when it was the final step. */
  | { type: 'STEP_SENT'; last: boolean }
  /** Out-of-office reply, sender mailbox paused, or a manual pause. */
  | { type: 'PAUSE' }
  | { type: 'RESUME' }
  | { type: 'REPLY' }
  | { type: 'HARD_BOUNCE' }
  | { type: 'UNSUBSCRIBE' }
  | { type: 'MEETING_BOOKED' }
  /** Manual stop, or the contact became suppressed or ineligible before a send. */
  | { type: 'STOP' };

export type EnrollmentEventType = EnrollmentEvent['type'];

export const ENROLLMENT_EVENT_TYPES: readonly EnrollmentEventType[] = [
  'ACTIVATE',
  'STEP_SENT',
  'PAUSE',
  'RESUME',
  'REPLY',
  'HARD_BOUNCE',
  'UNSUBSCRIBE',
  'MEETING_BOOKED',
  'STOP',
];

/** Statuses that hold the contact's one live sequence (`campaign_recipients_one_live_key`). */
export const LIVE_RECIPIENT_STATUSES = ['PENDING', 'ACTIVE', 'PAUSED'] as const;

export function isLiveEnrollment(status: RecipientStatus): boolean {
  return (LIVE_RECIPIENT_STATUSES as readonly string[]).includes(status);
}

/** The next status, or null when the event is not allowed (terminal states accept nothing). */
export function enrollmentTransition(
  status: RecipientStatus,
  event: EnrollmentEvent,
): RecipientStatus | null {
  switch (status) {
    case 'PENDING':
      switch (event.type) {
        case 'ACTIVATE':
          return 'ACTIVE';
        case 'UNSUBSCRIBE':
          return 'UNSUBSCRIBED';
        case 'STOP':
        case 'MEETING_BOOKED':
          return 'STOPPED';
        default:
          return null;
      }
    case 'ACTIVE':
      switch (event.type) {
        case 'STEP_SENT':
          return event.last ? 'COMPLETED' : 'ACTIVE';
        case 'PAUSE':
          return 'PAUSED';
        case 'REPLY':
          return 'REPLIED';
        case 'HARD_BOUNCE':
          return 'BOUNCED';
        case 'UNSUBSCRIBE':
          return 'UNSUBSCRIBED';
        case 'STOP':
        case 'MEETING_BOOKED':
          return 'STOPPED';
        default:
          return null;
      }
    case 'PAUSED':
      switch (event.type) {
        case 'RESUME':
          return 'ACTIVE';
        case 'REPLY':
          return 'REPLIED';
        case 'HARD_BOUNCE':
          return 'BOUNCED';
        case 'UNSUBSCRIBE':
          return 'UNSUBSCRIBED';
        case 'STOP':
        case 'MEETING_BOOKED':
          return 'STOPPED';
        default:
          return null;
      }
    case 'REPLIED':
    case 'BOUNCED':
    case 'UNSUBSCRIBED':
    case 'COMPLETED':
    case 'STOPPED':
      return null;
  }
}

/**
 * Whether a recipient can simply be removed from the campaign (row deleted). Only live leads
 * that were never contacted, in a campaign whose leads may still be removed (ADR-0057). After
 * launch an activated lead counts too, as long as nothing was sent (ADR-0062); the caller also
 * checks that the lead has no message rows.
 */
export function canRemoveEnrollment(status: RecipientStatus, lastSentAt: Date | null): boolean {
  return isLiveEnrollment(status) && lastSentAt === null;
}

/** Whether a lead can be stopped by hand (SND-07): any live enrollment. */
export function canStopEnrollment(status: RecipientStatus): boolean {
  return isLiveEnrollment(status);
}
