# ADR-0063: Inbox sync, reply detection and campaign progress

- **Status:** Accepted · **Date:** 2026-12-12
- **Implements:** PRD SND-04 (stop on reply, out-of-office pause), SND-08 (campaign progress);
  07-email-infrastructure §7 (inbox sync, DSN parsing, thread matching, inbound storage);
  ADR-0014 (sync every ~3 minutes); the P3.5 DSN hook (ADR-0062 §2).
- **Amends:** 06-background-jobs (the `inbox` queue; `inbox.process-message` is folded into
  `inbox.sync`; the `inbox-sync-lag` reconciler); ARCHITECTURE §5 (one dispatcher instead of a
  repeatable job per mailbox); DATABASE_DESIGN (`messages.inbound_kind`, `messages.attachments`,
  `inbox_connections.sync_failures|sync_retry_at|sync_error_code`); ADR-0060 (SP-04 counts only
  replies and unsubscribes; the tick resumes out-of-office pauses).
- **Owner decisions (2026-12-12):**
  1. **Out-of-office is rule-based now.** Auto-reply headers plus out-of-office phrases in English,
     German, French, Spanish and Dutch, and a deterministic return-date parser. The lead is paused
     until the stated date, clamped to [tomorrow, +30 days], or +7 days when no date is found, and
     the scheduler resumes it. Other auto-replies neither stop nor pause. The Phase 4 classifier may
     refine REPLY later; it never undoes a stop.
  2. **A reply stops all live leads of the contact.** A human reply from a contact's address stops
     every live enrollment of that contact in the workspace, even when no thread matches. The
     message is still stored and linked to the contact.

## Context
P3.4 sends and P3.5 can stop sending, but nothing read the connected mailboxes: replies did not stop
sequences, out-of-office replies did not pause, DSN bounces never reached
`BounceProcessor.recordDsn`, and the campaign page showed only totals. 07 §7 describes the design;
this ADR records how it was built and the choices the docs left open.

## Decision

### 1. Placement and libraries
- Sync, parsing, typing and storage live in **`email-engine`** (ARCHITECTURE module table: inbox sync
  and bounce parsing). The `inbox` module (classification, the unified inbox) stays Phase 4.
- Reading is the **mailboxes** module's job (`MailboxReader`), so `inbox_connections` keeps one writer:
  the reader commits the cursor, records failures and applies `AUTH_FAILED` through
  `MailboxStatusWriter` (DISCONNECTED or EXPIRED plus the `mailbox.attention` email).
- Campaign effects go through the **`INBOUND_EFFECTS`** port, implemented by `CampaignsInbound` and
  assembled in the worker-only `InboxSyncModule`. Campaigns already depends on email-engine
  (`OutboundSource`), so there is no cycle.
- **mailparser** parses MIME and **sanitize-html** sanitises HTML (both MIT and named in 07 §7;
  sanitize-html builds on `htmlparser2`, already a dependency). DOMPurify would need jsdom at runtime.

### 2. Reading (`MailboxReader.read`)
- **All three providers return raw MIME**, so one parser handles everything. Only INBOX is read; our
  own copies are skipped by `X-LGA-Ref` or a From equal to the mailbox address, and replays by the
  dedupe key.
- **IMAP** (`SmtpImapProvider.fetchInbox`): a read-only INBOX lock; the first sync starts at the
  current `UIDNEXT` (no historical import); then `UID SEARCH uid n:*`; a changed `UIDVALIDITY`
  searches `SINCE now−3d`. The cursor keeps its shape `{inbox: {uidValidity, uidNext}, sentFolder}`.
- **Microsoft Graph**: `mailFolders/inbox/messages/delta` (page size 50). The first cursor is
  `{since}`, a delta query filtered on `receivedDateTime ge since`; then `{nextLink}` or `{deltaLink}`
  (host `graph.microsoft.com` and a `/messages/delta` path enforced). `410` resyncs from now−3d.
  Bodies come from `messages/{id}/$value`.
- **Gmail**: `users.history.list` (`messageAdded`, `labelId=INBOX`) from `{historyId}`; the first
  sync takes the profile's current `historyId`. `404` resyncs with `messages.list?q=in:inbox
  newer_than:3d` (up to 200). Bodies come from `messages.get?format=raw`.
- **Size**: messages over 2 MB are read as headers only (Graph `internetMessageHeaders`, Gmail
  `format=metadata`, IMAP the first bytes). `ProviderHttp.bytes` adds raw responses with a per-call
  byte cap to the provider HTTP client.
- **Errors**: an OAuth `AUTH` failure retries once with a refreshed token; an auth failure then
  disconnects through the status machine. Other errors map to a `MailboxErrorCode` (`PROVIDER_BUSY`
  for 429) and never change the status.

### 3. Jobs
- New **`inbox`** queue (concurrency 4).
- **`inbox.sync-dispatch`** every 60 s (`upsertJobScheduler`): mailboxes that are `CONNECTED`,
  `PAUSED` or `ERROR` (not `DISCONNECTED` or `EXPIRED`), last synced over 3 minutes ago, not in
  backoff, in a workspace that is not deleted; the oldest 50; one `inbox.sync` each with the id
  `sync_{mailboxId}_{minuteBucket}`. Replies, bounces and unsubscribes are essential processing:
  never blocked by credits, standing, a paused mailbox or a kill switch (ADR-0062).
- **`inbox.sync`** takes the Valkey lock `lock:sync:{mailboxId}` (5 min), reads up to 4 × 50
  messages, processes each one in its own transaction, and commits the cursor after each read. A
  read failure sets `sync_failures`, `sync_error_code` and `sync_retry_at` (3 min, doubling, capped at
  60 min); a processing failure leaves the cursor before the failed message, so nothing is skipped.
  Success resets all three.
- **No `inbox.process-message` job.** Processing inside `inbox.sync` keeps payloads to ids (AD-14)
  and replays are safe because of the `(workspace, mailbox, rfc_message_id)` key. Known limit: a
  message that fails every time holds its mailbox's sync; it shows as `inbox_sync_lag` and in the
  Channels card.
- **`inbox-sync-lag`** (maintenance, every 5 min): `CONNECTED` mailboxes not synced for 15 minutes
  are logged (`inbox_sync_lag`, ids and lag seconds) and enqueued.

### 4. Typing (`classifyInbound`, pure, in this order)
1. A delivery report (`multipart/report; report-type=delivery-status`) or a MAILER-DAEMON /
   postmaster sender → **BOUNCE**. Bounce wording in a person's message stays a reply (TM-07).
2. Subject "unsubscribe" (our `List-Unsubscribe` mailto) → **UNSUBSCRIBE**.
3. Auto-reply headers (`Auto-Submitted` ≠ no, `X-Autoreply`, `X-Autorespond`, `X-Autogenerated`,
   `Precedence: auto_reply`) or an out-of-office or auto-reply subject → **OUT_OF_OFFICE** when an
   out-of-office phrase appears in the subject or the first 2,000 characters, else **AUTO_REPLY**.
4. `Precedence: bulk|list|junk` or `List-Id` → **AUTO_REPLY**.
5. Anything else → **REPLY**.

The return date reads ISO, numeric day-first and month-name dates in the five languages, takes the
latest date within a year (a notice names the start and the end), the day after an "until" word, and
a year-less date passed more than ~6 months ago rolls to next year.

### 5. Thread matching (07 §7.3)
1. `In-Reply-To` or `References` names one of this mailbox's messages (outbound preferred).
2. The provider thread id matches a conversation of this mailbox.
3. One of our Message-IDs (`<{uuid}.{tag}@domain>`) is quoted in the body. 07 named `X-LGA-Ref`
   here, but it is an HMAC and can't be reversed; a top-level `X-LGA-Ref` marks our own message,
   which is skipped.
4. The sender is a contact with a live, or completed within 30 days, enrollment from this mailbox
   and the normalised subject matches.
5. Unmatched: a new conversation, linked to the sender when they are a contact of this workspace
   (owner decision 2), else with no contact (the Phase 4 "Other" view).

The matched thread's contact is the person, so a colleague answering on the thread counts. Contacts
are looked up in the mailbox's workspace only.

### 6. Storage and effects (one transaction per message)
- A `messages` row: `INBOUND`, `RECEIVED`, `inbound_kind`, `is_bounce`, the contact and enrollment
  when known, the text, the sanitised HTML (07 §7.4 allowlist: images moved to `data-lga-src`, only
  `https:` and `mailto:` links with `rel="noopener noreferrer nofollow"`, four style properties,
  512 KB with a note) and `attachments` metadata (name, type, size). Attachments and raw MIME are
  never stored. A missing Message-ID gets `<{sha256(raw), 40 hex}@lga.invalid>`.
- **REPLY** → `onReply`: every live enrollment of the contact is locked (`FOR UPDATE`, the lock the
  send claim takes) and moves to `REPLIED` when we emailed it (else `STOPPED`, `stop_reason =
  replied`); live drafts are superseded and slots without a `SENDING` message released. A `REPLIED`
  event (dedupe `reply_{recipientId}`) is attributed to the last step sent.
- **OUT_OF_OFFICE** → `onOutOfOffice`: `ACTIVE` → `PAUSED` with `paused_until` and `next_action_at`
  set to the return date (a second notice moves it); audited as
  `campaign_recipient.out_of_office_paused`, actor `SYSTEM`. The minute tick resumes leads whose
  `paused_until` has passed in Active campaigns (`RESUME`, due now; windows and spacing apply).
  `paused_until` is only ever set by this rule.
- **UNSUBSCRIBE** → `UnsubscribeService.applyInTx` with method `MAILTO`: the same protected
  suppression, opt-out participants and audit as the link (07 §7 is more specific here than the
  classifier mention in SECURITY).
- **BOUNCE** → after commit, `BounceProcessor.recordDsn` for each recipient block × original
  Message-ID (at most 5). A report without RFC 3464 structure counts only for a 5.x.x status
  without delay wording, and then only as a soft bounce: a delayed message may still arrive, and a
  retry would send it twice.
- **AUTO_REPLY** → stored only.
- **SP-04** counts inbound messages with `inbound_kind` `REPLY` or `UNSUBSCRIBE`, or no kind (rows
  stored before this change). Bounces and auto-replies never block as "replied".
- **Race with a send**: the reply and the send claim lock the same recipient row. If the reply
  commits first, SP-04 blocks the send; if the claim commits first, the one provider call already in
  flight goes out (exactly-once), and the reply then ends the lead.

### 7. Progress (SND-08)
`GET .../campaigns/:id` adds, per step, `scheduled` (live leads waiting for it), `bounced` (hard
only) and `unsubscribed`, and `upcoming`: sends due in the next 24 hours (at most 50; reserved slot
or, marked estimated, the lead's due time). The campaign page polls every 30 s while Active or
Scheduled, shows "No emails sent yet. First send scheduled …", and the leads list shows "Out of
office until {date}". Mailbox cards show the sync error and when the mailbox last synced.

### 8. Dev and chaos tooling
`buildFakeInbound` writes a reply, out-of-office, auto-reply, hard or soft DSN or mailto unsubscribe
for one of our messages; the worker CLI `dev:inbound --message <id> --kind <kind>` delivers it to the
fake SMTP/IMAP mailbox's file-backed inbox (`FileInboxStore`, fake mode only). The Graph and Gmail
fakes serve fixtures.

## Consequences
- Replies stop sequences within one sync (≤ ~3 minutes plus the queue), deterministically and
  without credits.
- Real-provider sync is an owner check on staging (`infra/runbooks/gate3-chaos.md`).
- The Phase 4 classifier reads stored `REPLY` messages; it can add categories, never undo a stop.
