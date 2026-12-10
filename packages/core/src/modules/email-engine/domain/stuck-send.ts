// The stuck-send decision table (ADR-0023 §5, ADR-0060). Pure. A message left in SENDING (a
// crash or an uncertain answer) is looked up in the mailbox's sent mail:
//   found                                   → SENT
//   not found, the provider keeps Sent copies reliably (SMTP that saves Sent itself)
//                                           → FAILED (safe to schedule again)
//   not found, Sent copies unreliable (SMTP without them, Microsoft, Gmail: owner decision
//   2026-12-09)                             → UNCONFIRMED: SENT with delivery_unconfirmed, never resent
//   the lookup failed                       → RETRY_LATER, and after 24 h UNCONFIRMED
// Never resend when delivery is uncertain.

export type SentLookupResult = 'FOUND' | 'NOT_FOUND' | 'UNKNOWN';
export type StuckSendDecision = 'SENT' | 'FAILED' | 'UNCONFIRMED' | 'RETRY_LATER';

/** How long a message may sit in SENDING before the reconciler looks it up (06 §9). */
export const STUCK_SEND_AFTER_MS = 10 * 60 * 1000;
/** After this long without a usable lookup, stop asking and record it unconfirmed. */
export const STUCK_SEND_GIVE_UP_MS = 24 * 60 * 60 * 1000;

export function decideStuckSend(input: {
  lookup: SentLookupResult;
  reliableSentCopies: boolean;
  ageMs: number;
}): StuckSendDecision {
  if (input.lookup === 'FOUND') return 'SENT';
  if (input.lookup === 'NOT_FOUND') return input.reliableSentCopies ? 'FAILED' : 'UNCONFIRMED';
  return input.ageMs >= STUCK_SEND_GIVE_UP_MS ? 'UNCONFIRMED' : 'RETRY_LATER';
}
