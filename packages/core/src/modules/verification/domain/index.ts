// Pure verification rules (PRD ENR-02, §8.4, ADR-0050). No I/O.
import { VERIFICATION_FRESH_DAYS } from '@lga/contracts';

const DAY_MS = 24 * 60 * 60 * 1000;

export type VerificationResultValue =
  'VALID' | 'INVALID' | 'CATCH_ALL' | 'UNKNOWN' | 'DISPOSABLE' | 'ROLE';

/** Until when a check may be re-used at no charge (ENR-02 AC5: 60 days). */
export function freshUntil(checkedAt: Date, days = VERIFICATION_FRESH_DAYS): Date {
  return new Date(checkedAt.getTime() + days * DAY_MS);
}

/** The cut-off: a check made after this moment is still fresh. */
export function freshSince(now: Date, days = VERIFICATION_FRESH_DAYS): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

/**
 * Whether a result is charged and re-used (ADR-0050): UNKNOWN means the verifier could not tell,
 * so it is shown but not charged and not re-used, and a later retry costs one credit once.
 */
export function isChargeable(result: VerificationResultValue): boolean {
  return result !== 'UNKNOWN';
}

/** `ver:{contactId}:{yyyymmdd}` (10-billing §5.1): a replay on the same day never charges twice. */
export function verificationCreditKey(contactId: string, now: Date): string {
  return `ver:${contactId}:${now.toISOString().slice(0, 10).replaceAll('-', '')}`;
}

export interface VerifiableContact {
  email: string | null;
  emailStatus: string;
  emailVerifiedAt: Date | null;
  status: string;
  deletedAt: Date | null;
  verificationRequestedAt: Date | null;
  /** The contact's company status; null when it has no company. */
  companyStatus?: string | null;
}

export type VerifyDecision =
  | { kind: 'queue' }
  | { kind: 'fresh' }
  | { kind: 'skip'; reason: 'DELETED' | 'EXCLUDED' | 'NO_EMAIL' | 'PENDING' };

/**
 * What a verification request does with one contact (before the suppression check, which needs
 * I/O): deleted, excluded, address-less and already-pending contacts are skipped; a contact with
 * a chargeable result from the last 60 days is already fresh (no new charge, ENR-02 AC5).
 */
export function decideVerify(contact: VerifiableContact, now: Date): VerifyDecision {
  if (contact.deletedAt) return { kind: 'skip', reason: 'DELETED' };
  if (contact.status !== 'ACTIVE') return { kind: 'skip', reason: 'EXCLUDED' };
  // A company the user excluded or marked do not contact is never checked or charged (Gate 2 F1).
  if (contact.companyStatus && contact.companyStatus !== 'ACTIVE')
    return { kind: 'skip', reason: 'EXCLUDED' };
  if (!contact.email) return { kind: 'skip', reason: 'NO_EMAIL' };
  if (contact.verificationRequestedAt) return { kind: 'skip', reason: 'PENDING' };
  const checked = !['UNVERIFIED', 'NOT_FOUND', 'UNKNOWN'].includes(contact.emailStatus);
  if (checked && contact.emailVerifiedAt && contact.emailVerifiedAt > freshSince(now)) {
    return { kind: 'fresh' };
  }
  return { kind: 'queue' };
}
