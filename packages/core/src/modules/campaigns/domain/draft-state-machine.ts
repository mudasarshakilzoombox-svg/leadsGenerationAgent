import type { DraftStatus } from '@lga/contracts';

/**
 * Message draft lifecycle (CAM-04, APR-01, ADR-0058), pure. Whether a draft with blocking lint
 * issues may be approved, and who may approve it, are checked by the caller.
 */
export type DraftEvent =
  /** The Copywriter (or an L0 template render) stored the draft. */
  | { type: 'GENERATED' }
  /** Generation failed for good (invalid output, refusal, suppression). */
  | { type: 'FAIL' }
  /** "Couldn't generate: retry", or a paused generation resumes. */
  | { type: 'RETRY' }
  /** A human edit; `approve` saves it as the approved version (APR-01 AC3). */
  | { type: 'EDIT'; approve: boolean }
  | { type: 'APPROVE' }
  /** Reject = don't email this lead (owner decision 2026-12-07). */
  | { type: 'REJECT' }
  /** Regenerated, or the step's content changed. */
  | { type: 'SUPERSEDE' }
  | { type: 'SEND' };

export function draftTransition(status: DraftStatus, event: DraftEvent): DraftStatus | null {
  switch (status) {
    case 'PENDING_GENERATION':
      switch (event.type) {
        case 'GENERATED':
          return 'NEEDS_REVIEW';
        case 'FAIL':
          return 'GENERATION_FAILED';
        case 'SUPERSEDE':
          return 'SUPERSEDED';
        default:
          return null;
      }
    case 'GENERATION_FAILED':
      switch (event.type) {
        case 'RETRY':
          return 'PENDING_GENERATION';
        case 'SUPERSEDE':
          return 'SUPERSEDED';
        default:
          return null;
      }
    case 'NEEDS_REVIEW':
      switch (event.type) {
        case 'EDIT':
          return event.approve ? 'APPROVED' : 'NEEDS_REVIEW';
        case 'APPROVE':
          return 'APPROVED';
        case 'REJECT':
          return 'REJECTED';
        case 'SUPERSEDE':
          return 'SUPERSEDED';
        default:
          return null;
      }
    case 'APPROVED':
      switch (event.type) {
        // Editing an approved draft needs a new approval unless approved in the same step.
        case 'EDIT':
          return event.approve ? 'APPROVED' : 'NEEDS_REVIEW';
        case 'REJECT':
          return 'REJECTED';
        case 'SUPERSEDE':
          return 'SUPERSEDED';
        case 'SEND':
          return 'SENT';
        default:
          return null;
      }
    case 'REJECTED':
    case 'SUPERSEDED':
    case 'SENT':
      return null;
  }
}

/**
 * Drafts that hold the recipient's one live draft per step (`message_drafts_one_live_key`). A
 * failed generation does not: "Generate drafts" supersedes it and writes a new version.
 */
export const LIVE_DRAFT_STATUSES = [
  'PENDING_GENERATION',
  'NEEDS_REVIEW',
  'APPROVED',
] as const satisfies readonly DraftStatus[];

export function isLiveDraft(status: DraftStatus): boolean {
  return (LIVE_DRAFT_STATUSES as readonly string[]).includes(status);
}
