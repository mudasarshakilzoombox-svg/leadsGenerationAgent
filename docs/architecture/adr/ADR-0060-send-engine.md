# ADR-0060: Scheduler and send engine with SendPolicy and exactly-once delivery

- **Status:** Accepted · **Date:** 2026-12-10
- **Implements:** PRD SND-01 (scheduler, send windows, caps, spacing), SND-02 (SendPolicy before every
  send, recorded block reason), SND-03 (compliant MIME: footer, List-Unsubscribe one-click,
  threading); 07-email-infrastructure §4 (SP-01 to SP-13, result mapping); ADR-0023 (exactly-once).
- **Amends:** ADR-0023 decisions 1, 3 and 5 (see its "As implemented" section); 06-background-jobs
  §2 (two new queues) and §9 (three new reconcilers); 07 §3.1 (`smtp_saves_sent` detection deferred);
  DATABASE_DESIGN (two columns, one partial index); ARCHITECTURE §3 (the `email-engine` module and
  the campaigns → email-engine edge).
- **Owner decisions (2026-12-09):**
  1. **Real sending stays off until P3.5.** `OUTREACH_SENDING` (`on|off`) defaults to `on` in fake
     mode and `off` in real mode. It is also SendPolicy's SP-02 global kill switch. The owner turns it
     on after compliance part 2 (unsubscribe page, bounce processing, auto-pause) is in.
  2. **Microsoft and Gmail crash recovery.** A message whose Message-ID is not found in sent items is
     recorded as `SENT` with `delivery_unconfirmed` and never resent. Scopes stay least-privilege
     (no `Mail.ReadWrite`, no `gmail.compose`).
  3. **Stale verification (SP-06).** A check older than 60 days holds the send and queues a new check
     with `VerificationService.ensureFresh` when auto-verify is on (the verification job charges or
     releases its credit as usual); otherwise the send is held and looked at again in 6 h. The lead
     stops if the new result isn't sendable.
  4. **Step-1 drafts are never written automatically.** `draft-generation-due` only writes steps 2
     and later. A lead without an approved step-1 draft waits; it shows in the review queue.

## Context
P3.3 left launched campaigns in `ACTIVE` or `SCHEDULED` with nothing sending. P3.4 adds the scheduler,
the send path and its crash recovery. AGENTS.md rule 11 requires that no code path reaches a
mailbox send without SendPolicy; ADR-0023 requires that no prospect gets the same step twice, even
across worker crashes, Valkey loss and job redelivery.

## Decision

### 1. Modules
- **`email-engine`** (new; owner of outbound `messages`, `conversations`, `message_events`):
  - `domain/send-policy.ts`: pure `evaluateSendPolicy(snapshot)`, one function per SP rule in table
    order, the first failure wins. An allowed result carries a branded `AllowedSend` that only this
    function creates, and the delivery step takes it as a parameter.
  - `domain/send-result.ts`: provider failure → `TRANSIENT | AUTH | THROTTLE | HARD_BOUNCE |
    PERMANENT | UNCERTAIN` (07 §4.3). No reply from DATA on, an HTTP timeout, a network failure
    without an answer, an unreadable 2xx and anything unexpected are `UNCERTAIN`.
  - `domain/stuck-send.ts`: the ADR-0023 decision table, with owner decision 2.
  - `domain/message-id.ts`: `<{messageUuid}.{base32(sha256(recipient:step))[0..16]}@{sender-domain}>`
    and the opaque `X-LGA-Ref` (HMAC of the message id; no PII).
  - `application/mime-builder.ts`: nodemailer's `mail-composer` (already a dependency): one `To`,
    sanitised display name, CR/LF in the subject rejected, RFC 2047 encoding, text then minimal
    escaped HTML, the mailbox signature, then the footer added by the builder (legal name, postal
    address, "Why am I receiving this?" privacy link, unsubscribe link), `List-Unsubscribe` (https +
    mailto) and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, `In-Reply-To`/`References` for
    follow-ups, file and URL access disabled.
  - `application/outbound-sender.ts`: the only file allowed to import the mailbox sender.
  - `application/outbound-source.ts`: the `OutboundSource` port.
- **`campaigns`** implements the source (`CampaignSendSource`) and the tick (`CampaignScheduler`).
  `domain/scheduling.ts` holds the pure slot, cap and window math. New edge: campaigns →
  email-engine. No cycle: email-engine reaches campaigns only through the injected port.
- **`mailboxes`** adds `MailboxSender` (`send`, `findSent`, `appendToSent`, `reliableSentCopies`),
  exported from `mailboxes/sending.ts` and not from the module index; the send-side row helpers
  `lockSendingMailbox`, `reserveMailboxSlot`, `recordMailboxSent`.
- **`integrations`** adds `sendMime` and `findSent` to the Graph and Gmail adapters (and their
  fakes), `ProviderOperation.maxAttempts` (a send is one attempt), and a raw text request body for
  Graph's MIME send.
- **`billing`** adds `EmailAllowance` (EMAIL_SENT rows in `usage_ledger`): `reserve` under the
  advisory lock `limit:emails:{workspace}`, `settle`, `release`; limits from `plans.ts` with
  Super Admin `OVERRIDE` entitlements. `CreditsService` stays credits-only.
- **`compliance`** adds `SuppressionWriter.addAddressInTx` for a synchronous hard bounce.

**Enforcement of rule 11.** A dependency-cruiser rule allows only `outbound-sender.ts` (and the Nest
wiring) to import `mailboxes/sending.ts`. An architecture test fails on `.sendRaw(`/`.sendMime(`
calls outside the mailbox sender and its OAuth transport, on any other use of `MailboxSender`, and on
`.sendMail(` outside the SMTP adapter and the system mailer.

### 2. The generic engine and its source
`OutboundSender.send(ref)` loads the safety-critical state itself: workspace status, standing and
past-due grace, the kill switch, suppression of the address and its domain, the mailbox (locked),
its sends today and effective cap, the footer, and the allowance. The source supplies only what
depends on where the message comes from: campaign and enrollment active, replied since enrollment,
the email status and age, the catch-all cap, the country policy, the draft (approved, content hash
unchanged, facts still present), launch approval (setting on and a Member creator), the recipient's
send window, and the content. The source also applies the actions after a block, a send or a
failure. A source can't skip a check; Phase 4 inbox replies plug in as a second source with the
reduced policy (07 §6).

### 3. Exactly once (ADR-0023)
1. **Claim transaction:** the source locks the recipient row (`FOR UPDATE`); a live outbound message
   for the step (anything but `FAILED`) means a duplicate; the mailbox row is locked; SendPolicy runs;
   if it passes, the allowance is reserved (re-checked under its lock) and the message is inserted
   as `SENDING` with its pre-generated Message-ID. `messages_exactly_once_key` is the last line: a
   unique violation is a duplicate.
2. **One provider attempt.** `ProviderCaller` is told `maxAttempts: 1`; an OAuth send retries once
   only after a refused token (nothing was sent).
3. **Finish transaction:** `SENT` or `FAILED`, the event (dedupe `sent_{id}`, `failed_{id}`,
   `bounced_{id}`), the allowance settled or released, mailbox bookkeeping, then the source's hook.
   It locks the mailbox row first: the event insert takes a key-share lock through its foreign key,
   and upgrading that to the mailbox update later deadlocked with a claim queued on the same row
   (seen in the integration test).
4. **UNCERTAIN** stays `SENDING` and is never retried. `email-send-stuck` (every 5 min, rows older
   than 10 min) looks the Message-ID up: found → `SENT`; not found with reliable Sent copies (SMTP with
   `smtp_saves_sent = true`) → `FAILED` and scheduled again; not found otherwise (owner decision 2) →
   `SENT` with `delivery_unconfirmed`; the lookup failed → next sweep, unconfirmed after 24 h.
5. The `email.send` job id is `send_{recipient}_{step}_{slotMs}` (ADR-0023 amended): a rescheduled
   send needs a new job while BullMQ still keeps the completed one; duplicates are stopped by the
   database, not the job id.

### 4. Scheduler (`campaign.schedule-tick`, queue `campaign-scheduler`, every 60 s, no retries)
Single-flight through a Valkey lock (`lock:schedule-tick`, 55 s) plus `SKIP LOCKED` on recipients;
it does nothing while `OUTREACH_SENDING` is off. Each tick:
1. `SCHEDULED` campaigns past `start_at` become `ACTIVE`.
2. `PENDING` leads of `ACTIVE` campaigns get a sticky sender (`distributeByCapacity` over connected
   senders) and become `ACTIVE`, due now (≤ 500 per tick).
3. Due leads (≤ 500 per tick, ≤ 100 per workspace): a contact that was deleted or lost its address
   stops; a missing approved draft holds 15 min (`NO_APPROVED_DRAFT`); a sender that is not connected
   is replaced only before the first send (the thread stays in one mailbox), otherwise the lead holds
   1 h; caps must have room (mailbox: effective limit minus sent and scheduled today; campaign
   `daily_cap`; trial 25 a day; an exhausted month or trial total pauses the campaign); the slot is
   `max(now, next_free_slot_at)`, the next one `min_interval × [1, 2.5)` later, under the mailbox row
   lock; outside the recipient's window (or booked past its end) the lead waits for the next window
   opening plus up to 20 min of jitter. Caps count UTC days; windows are the recipient's local time.
4. `email.send` jobs are enqueued after commit, delayed to the slot, ids only.
5. `ACTIVE` campaigns without live leads complete.

### 5. Actions after a block (every block clears the slot and records `last_block_reason`)
| Block | Action |
|---|---|
| SP-03 `NOT_ACTIVE` | clear the slot only |
| SP-04 `REPLIED` | enrollment `REPLIED` |
| SP-05 `SUPPRESSED` | enrollment `STOPPED` (`suppressed`) |
| SP-06 `NOT_SENDABLE` | enrollment `STOPPED` (`email_not_sendable`) |
| SP-06 `STALE` | re-verify after commit and hold 30 min (owner decision 3), or hold 6 h |
| SP-06 `CATCH_ALL_CAP`, SP-10 `DAILY_CAP`, SP-12 `DAY` | hold until the next UTC day |
| SP-07 `COUNTRY_POLICY` | enrollment `STOPPED` (`country_policy`) |
| SP-10 `OUTSIDE_WINDOW` | due now; the tick moves it to the next window |
| SP-10 `NOT_CONNECTED` | hold 1 h |
| SP-11, SP-12 `TOTAL` | campaign `PAUSED` (`EMAIL_LIMIT_REACHED`); `campaign-email-limit-resume` (renamed `campaign-auto-pause-resume` in ADR-0062) resumes it when there is room (PRD §8.3) |
| SP-01, SP-02, SP-08, SP-09, SP-13 | hold (1 h; a draft 15 min). Pausing would need Resume, which arrives in P3.5 |

### 6. Actions after a provider failure
`HARD_BOUNCE` (synchronous 5.1.x): `HARD_BOUNCE` suppression, enrollment `BOUNCED`, a `BOUNCED`
event with `bounceType: HARD` (contact status `INVALID` and asynchronous bounces are P3.5). `AUTH`:
mailbox `DISCONNECTED` through `MailboxStatusWriter` (emails after commit), lead held 1 h.
`THROTTLE`: mailbox paused 24 h, lead held. `PERMANENT`: enrollment `STOPPED` (`send_failed`).
`TRANSIENT` (and "not delivered" from the reconciler): the message is `FAILED`, the allowance
released, the lead held 15 min and scheduled again by the tick, with a new message row and
Message-ID. Job-level retries (3, exponential from 60 s) only cover failures before the provider
call; a lost job is found by `email-send-orphans` (slot older than 15 min, no message in flight).

### 7. Schema (expand-only migration `20261213100000_send_engine`)
`campaign_recipients.last_block_reason`, `last_block_at`; partial index
`messages_outbound_mailbox_day_idx (inbox_connection_id, created_at) WHERE direction = 'OUTBOUND'`
for the mailbox's sends today. Everything else (`rfc_message_id`, `delivery_unconfirmed`,
`messages_exactly_once_key`, `next_free_slot_at`, `scheduled_send_at`, `EMAIL_SENT`) existed.

### 8. Fake mode
The fake mailbox keeps the Message-IDs it "sent" in a Sent store: in memory in tests, a JSONL file on
the private file volume (`system/fake-mail/{mailbox}.jsonl`) in dev, so a killed worker still finds
its sends (Gate 3 chaos). Tests script send outcomes per mailbox (`failure`, `accept-then-throw`,
`lost`). The Graph and Gmail fakes accept sends and find nothing in sent items.

## Deferred
- `smtp_saves_sent` detection by a test send at connect (07 §3.1): presets set it; unknown means
  "unreliable", so recovery records unconfirmed sends rather than resending.
- Workspace and mailbox kill switches, the unsubscribe page `/u/:token`, bounce parsing, campaign
  auto-pause and Pause/Resume controls (P3.5); per-workspace fairness leases on `email-send` (the
  tick's per-workspace cap bounds a burst instead).
- Graph threading (`createReply`) needs `Mail.ReadWrite`; follow-ups thread through
  `In-Reply-To`/`References`, which Outlook groups by conversation.

## Alternatives considered
- **Pause the campaign for every block** (07 §4.1 "pause" wording): without Resume (P3.5) a paused
  campaign could not be restarted; holds are re-evaluated automatically instead.
- **Retry transient failures inside the job** (BullMQ `attempts`): each retry would need a new claim
  anyway, and the tick already handles windows and caps; a 15-minute hold is simpler and visible.
- **Per-source send paths:** each would repeat (and could skip) the safety checks.

## Consequences
- ➕ Exactly-once is enforced by PostgreSQL in three places (row lock, live-message check, partial
  unique index), independent of Valkey.
- ➕ Every send path goes through one class, checked by dependency-cruiser and a test.
- ➖ On Microsoft, Gmail and SMTP without reliable Sent copies, a crash right after submission records
  the step as sent (unconfirmed) even if it never left.
- ➖ The tick reads per lead in its own transaction; 500 leads a minute is ample for the launch scale
  (KVM 2) and is bounded per tick.

## Verification
- Unit: one case per SP rule (pass and block, the 60-day boundary, catch-all cap, a Member campaign
  with and without approval), result classification (421/450/451/452/535/550 5.1.1/5.7.x/554, DATA
  without reply, Graph and Gmail kinds), the stuck-send table, Message-ID, MIME headers and
  injection, scheduling across time zones and DST, the allowance.
- Integration (worker, real PostgreSQL and Valkey, fake mailbox): launch → tick → send → threaded
  follow-up → completion; five concurrent claims send once; replays; crash after accept; lost sends
  with reliable and unreliable Sent copies; the stuck-send sweep; each block action; refusals; the
  monthly allowance pause and resume; trial 25/day and 100 total; orphans; the kill switch; no
  step-1 drafts.
- Integration (core): `SmtpImapProvider` send, refused recipient (550 5.1.1), IMAP append and
  Message-ID search against GreenMail; Graph and Gmail send and lookup against their fakes.
- Gate 3 chaos: `infra/scripts/gate3-chaos.mjs` and `infra/runbooks/gate3-chaos.md`. Dev runs on
  2026-12-10 (60 leads × 2 steps, 3 fake mailboxes):
  - Run 1: 6 kills, queues obliterated 3 times. 120 of 120 sent, 28 lost jobs recovered by
    `email-send-orphans`, no duplicates.
  - Run 2: 3 s submissions, 4 kills, 8 sends cut mid-flight. `email-send-stuck` found 1 in Sent
    (`SENT`), marked 5 `FAILED` on reliable mailboxes (sent again with new Message-IDs) and 2
    `SENT` unconfirmed on unreliable ones (never repeated; neither had reached Sent). No
    duplicates in the database or in the Sent folders.
