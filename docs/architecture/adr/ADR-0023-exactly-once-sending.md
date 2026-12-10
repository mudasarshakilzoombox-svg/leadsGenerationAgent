# ADR-0023: Exactly-once sending via deterministic Message-ID and DB constraints

- **Status:** Accepted (implemented by [ADR-0060](ADR-0060-send-engine.md), 2026-12-10) · **Date:** 2026-11-26 · PRD SND-01 AC3
- **Amended by ADR-0060:** decision 1 (the job id carries the slot; exactly-once comes from PostgreSQL), decision 3 (table `messages`, key `(recipient_id, step_id)`), decision 5 (Microsoft and Gmail "not found" is unconfirmed, not FAILED: owner decision 2026-12-09). The original text is kept below.

## Context
Sending the same cold email twice to a prospect damages the customer's reputation and trust. Workers can crash between the provider accepting a message and our DB commit. Queues can redeliver jobs. Plain SMTP servers often don't keep a copy in "Sent", so "not found in Sent" doesn't prove "not delivered".

## Decision
1. Deterministic BullMQ `jobId` `send_{enrollmentId}_{stepId}` (built with `jobId()`, because BullMQ rejects `:` in custom ids).
2. The scheduler sets `scheduled_send_at` under `FOR UPDATE SKIP LOCKED` (no double scheduling).
3. Before calling the provider, the processor creates `email_messages` (status `SENDING`) with a **pre-generated RFC `Message-ID`**. The partial unique index `(enrollment_id, step_id) WHERE direction='OUTBOUND' AND status<>'FAILED'` guarantees only one live send record.
4. After provider success, the status becomes `SENT`. For SMTP/IMAP mailboxes whose server doesn't save sent mail automatically (detected at connection time), we then `APPEND` the message to the IMAP Sent folder so the user sees it.
5. **Crash recovery prefers at-most-once.** A `SENDING` row older than 10 min is reconciled by searching sent items for the `Message-ID` (Graph `internetMessageId`, Gmail `rfc822msgid:`, IMAP `SEARCH HEADER Message-ID`):
   - Found: `SENT`.
   - Not found, and the provider reliably records sent mail (Graph, Gmail, SMTP hosts that auto-save to Sent): `FAILED`, eligible for rescheduling.
   - Not found on an SMTP host **without** reliable Sent copies: mark `SENT` with `delivery_unconfirmed = true` and continue the sequence. **Never resend when delivery is uncertain.**

## Alternatives considered
- **At-least-once with dedupe by recipient:** still risks duplicates in the crash window.
- **Provider idempotency keys:** not available for SMTP, and inconsistent across providers.

## Consequences
- ➕ No duplicates under Valkey loss, redelivery or worker crashes.
- ➖ In a rare crash window on SMTP hosts without Sent copies, one step may be recorded as sent although it wasn't delivered. This is accepted as a better outcome than a duplicate email, and it's visible via the `delivery_unconfirmed` flag.

## Verification
The Gate 3 chaos test (per provider kind). Unit tests for the reconciler decision table.

## As implemented (ADR-0060, 2026-12-10)
- The `email.send` job id is `send_{recipientId}_{stepId}_{slotMs}`: a rescheduled send needs a new
  job while BullMQ still keeps the completed one, and duplicates are stopped by PostgreSQL in any
  case (the claim locks the recipient row, checks for a live message and inserts under
  `messages_exactly_once_key`).
- Microsoft Graph and Gmail may not keep our Message-ID in sent items, and we keep least-privilege
  scopes (no drafts). So "not found" there is recorded as `SENT` with `delivery_unconfirmed`, like
  SMTP without reliable Sent copies. Only SMTP mailboxes with `smtp_saves_sent = true` treat "not
  found" as `FAILED`. This can be relaxed once `provider:check` with real accounts shows the
  Message-ID is kept (owner decision 2026-12-09).
- A lookup that fails is retried on the next sweep; after 24 h without a usable answer the message is
  recorded as unconfirmed.
