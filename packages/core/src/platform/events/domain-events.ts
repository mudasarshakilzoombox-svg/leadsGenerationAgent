/**
 * In-process domain events (AGENTS.md rule 4, `@nestjs/event-emitter`): a downstream module
 * reacts to an upstream one without importing it. Emitted after the transaction commits.
 * Payloads carry ids only.
 */

/** "Looks right" on a business profile (BIZ-03 AC3): the ICP Strategist starts (ICP-01 AC1). */
export const BUSINESS_PROFILE_CONFIRMED = 'business_profile.confirmed';

export interface BusinessProfileConfirmedEvent {
  workspaceId: string;
  businessProfileId: string;
  actorUserId: string | null;
  requestId: string;
}

/** A discovery run finished (COMPLETED, FAILED or CANCELED; DISC-03). Notifications: NOT-01. */
export const DISCOVERY_FINISHED = 'discovery_run.finished';

export interface DiscoveryFinishedEvent {
  workspaceId: string;
  discoveryRunId: string;
  status: 'COMPLETED' | 'FAILED' | 'CANCELED';
  actorUserId: string | null;
}

/** A CSV import finished (COMPLETED or FAILED; DISC-04). Notifications: NOT-01. */
export const IMPORT_FINISHED = 'import_batch.finished';

export interface ImportFinishedEvent {
  workspaceId: string;
  importBatchId: string;
  status: 'COMPLETED' | 'FAILED';
  actorUserId: string | null;
}

/**
 * A contact got a new email address outside discovery and import: added or edited by hand, or
 * found by the email finder (ENR-01). Verification reacts when auto-verify is on (ENR-02 AC1).
 */
export const CONTACT_EMAIL_SET = 'contact.email_set';

export interface ContactEmailSetEvent {
  workspaceId: string;
  contactId: string;
  actorUserId: string | null;
}
