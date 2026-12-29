# 07. Email Infrastructure

> Status: Draft for review · Related: [ADR-0008](adr/ADR-0008-customer-mailboxes-only.md), [ADR-0014](adr/ADR-0014-polling-inbox-sync.md), [ADR-0015](adr/ADR-0015-tracking-off-links-domain.md), [ADR-0023](adr/ADR-0023-exactly-once-sending.md), [ADR-0024](adr/ADR-0024-hmac-unsubscribe-tokens.md), [INTEGRATIONS.md](../INTEGRATIONS.md) §6

## 1. Two separate email systems

| | **Outreach mail** | **System mail** |
|-|------------------|-----------------|
| Purpose | Cold sequences, replies to prospects | Verification, resets, invites, alerts, digests, billing notices |
| Sent through | The **customer's own mailbox** (SMTP, Microsoft Graph, Gmail API) | Amazon SES **or** Resend from `notify.<app-domain>` |
| From | Customer's address | `no-reply@notify.<app-domain>` |
| Volume controls | Caps, ramp-up, spacing, windows, plan allowance | Provider limits only |
| Code path | `email-engine` + `SendPolicy` | `notifications` module |

**The two never mix.** The `notifications` module cannot send to contacts (its API only accepts `userId` recipients), and `email-engine` cannot send through SES or Resend (ADR-0008).

## 2. Domains and DNS

| Domain | Purpose | Records we need |
|--------|---------|-----------------|
| `app.<domain>` | Web app + API | A/AAAA → VPS (optionally Cloudflare-proxied) |
| `notify.<domain>` | System mail | SPF include for SES or Resend, DKIM CNAMEs/TXT, `_dmarc` (`p=quarantine`, then `reject`), custom MAIL FROM (SES) |
| `links.<separate-domain>` | Unsubscribe pages, future click redirects | A/AAAA → VPS. Separate registrable domain to isolate reputation |
| Customer domains | Outreach | **Customer** must have SPF, DKIM and DMARC. We check them (§9) |

## 3. Mailbox connection flows

### 3.1 SMTP/IMAP (launch priority)

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant A as API
    participant SMTP as SMTP server
    participant IMAP as IMAP server
    U->>A: POST /mailboxes (preset or host, ports, security, username, password)
    A->>A: Validate host - not IP literal or private range (SafeFetch DNS policy)
    A->>SMTP: Connect TLS (465) or STARTTLS (587), AUTH, then QUIT (no send)
    A->>IMAP: Connect TLS 993, LOGIN, SELECT INBOX, read UIDVALIDITY and UIDNEXT, LOGOUT
    alt Both succeed
        A->>A: FieldCrypto encrypt credentials, store provider_connections + inbox_connections (CONNECTED)
        A-->>U: 201 Connected, start DNS check
    else Failure
        A-->>U: 422 with mapped error on the field to fix (wrong password, app password required, TLS error, host unreachable)
    end
```

- Connection tests run in the API with a 15 s total timeout. The host must resolve to a public IP (the same IP policy as SafeFetch), which prevents probing internal services through "SMTP host" fields (TM-06).
- Certificates are validated (`rejectUnauthorized: true`), with no plaintext auth fallback.
- The initial IMAP cursor is set to `UIDNEXT`, so we don't import historical mail. It is stored in `inbox_connections.sync_cursor` with the `\Sent` folder name.
- **As implemented (P3.1a, ADR-0053):** the API connects to the resolved public IP with the hostname for SNI; SMTP and IMAP are tested in parallel; the password is sealed in `provider_connections` and never shown again; the sending domain is upserted and `domain.dns-check` is enqueued after commit. Ramp-up starts at the first connect.
- **Sent-copy detection:** after connecting, a self-addressed test send (optional, user-confirmed) or the provider preset tells us whether the SMTP server saves sent mail automatically (`inbox_connections.smtp_saves_sent`; set from the preset in P3.1a, by the test send in P3.4). If it doesn't, every outreach send is followed by an IMAP `APPEND` to the Sent folder (detected via `SPECIAL-USE \Sent`), so the user sees it in their mail client and crash reconciliation can find it (ADR-0023).
- **As implemented (P3.4, ADR-0060):** the test send is deferred; `smtp_saves_sent` comes from the preset, and unknown counts as unreliable (an `APPEND` after every send, and a lost send is recorded as unconfirmed rather than resent). Sending connects to the pinned public IP like the connection test; the Message-ID lookup searches the `\Sent` folder by header.

### 3.2 Microsoft 365 (Graph, OAuth)

Authorization code + PKCE with `state` bound to session + workspace + `mailbox.connect` intent. Scopes (least privilege, ADR-0053): `offline_access Mail.Send Mail.Read User.Read`. Tokens go to `provider_connections` (encrypted). `mailbox.token-refresh` refreshes 15 min before expiry. On `invalid_grant` the mailbox becomes `DISCONNECTED`, its campaigns stop scheduling from it, and the owner is notified (MBX-01 AC2).

**As implemented (P3.1b, ADR-0054):**
- **App and scopes.** The sign-in Entra app with the delegated mail permissions added (`MS_OAUTH_CLIENT_ID/SECRET`, read by api and worker). Scopes `Mail.Send Mail.Read User.Read offline_access`. The address comes from Graph `/me?$select=id,mail,userPrincipalName`; no ID token is used.
- **State.** `GET /workspaces/:id/mailboxes/oauth/microsoft/start` sets a signed `__Host-lga_mbx_oauth` cookie (10 min) with the state, the PKCE S256 verifier, the workspace, the user, an HMAC of the session id and, on reconnect, the mailbox id. The callback `GET /api/v1/mailboxes/oauth/microsoft/callback` rejects a missing, forged or expired cookie, another provider, user or session (`STATE_INVALID`), checks membership and permission again, and always clears the cookie. The outcome redirects to `/{slug}/integrations?mailbox=<result>`.
- **Connect order.** Exchange the code (PKCE verifier, exact redirect URI) → check the granted scopes (no `Mail.Send` → `SCOPE_MISSING`) → the connection test → duplicate address (`DUPLICATE`) and plan limit (`QUOTA_EXCEEDED`) → one transaction under the `mailboxes` limit advisory lock: tokens sealed in `provider_connections` through `MailboxCredentials.createOAuth`, the `inbox_connections` row (provider `MICROSOFT`, ramp-up started), the sending-domain upsert, the sync cursor seed `{since}` (so sync never imports old mail) and the audit `mailbox.connected` with the granted scopes (never tokens) → after commit, `domain.dns-check`. Consent errors map to `ADMIN_CONSENT_REQUIRED` (`AADSTS65001`, `AADSTS90094`, `AADSTS90095`, `AADSTS900941`, `consent_required`) and `CONSENT_DENIED` (`access_denied`).
- **Connection test.** Graph `GET /me` and `GET /me/mailFolders/inbox`. No message is read or sent: the granted scope proves send permission. The daily health check (MBX-06) uses the same calls: 401/403 or `invalid_grant` → `AUTH_FAILED` → `DISCONNECTED`; 429 → `PROVIDER_BUSY` (no status change); 5xx or timeout → `CONNECTION_FAILED` → `ERROR`.
- **Token refresh.** The `mailbox-token-refresh-due` reconciler enqueues `mailbox.token-refresh` for connections whose token expires within 15 min. The refresh runs under a Valkey lock per connection and writes with an optimistic guard on the old `token_expires_at`, so a parallel refresh never overwrites a newer token; a rotated refresh token is stored (Microsoft rotates it). A test or health check refreshes inline when the token expires within 2 min. A refused refresh (`invalid_grant`) marks the connection `EXPIRED` and the mailbox `AUTH_FAILED` → `DISCONNECTED` ("Reconnect needed"), and sends `mailbox.attention` emails to the mailbox owner and the workspace Owner (MBX-01 AC2). A transient error keeps the token and retries.
- **Reconnect** consents again for the same mailbox. A different account answers `ACCOUNT_MISMATCH` and changes nothing; otherwise the tokens are replaced and the plan limit is checked again when the mailbox was `DISCONNECTED`.
- **Disconnect** crypto-shreds the tokens. Microsoft has no per-app revoke for delegated tokens; the confirmation points to myapps.microsoft.com (work) or account.microsoft.com (personal).
- **Sending (P3.4, ADR-0060).** `POST /me/sendMail` with the base64 MIME (`text/plain` body, 202), one attempt; the Message-ID is looked up with `GET /me/mailFolders/sentitems/messages?$filter=internetMessageId eq '…'`. No `createReply` (it needs `Mail.ReadWrite`): follow-ups thread through `In-Reply-To`/`References`. Not found after a crash → `SENT` with `delivery_unconfirmed` (owner decision 2026-12-09). Inbox sync in P3.6.

### 3.3 Gmail (OAuth, testing mode)

The same flow with Google scopes `gmail.send gmail.readonly` (least privilege, ADR-0053). The UI offers it only if the user's email is on the `GMAIL_OAUTH_TEST_USERS` allowlist (Google testing mode) and otherwise shows the app-password guide (ADR-0008).

**As implemented (P3.1b, ADR-0054):**
- **App and scopes.** A separate Google client from sign-in (`GMAIL_OAUTH_CLIENT_ID/SECRET`), so sign-in never depends on the mailbox app's verification state. Scopes `https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly`, no `openid email`: the address comes from `users.getProfile`.
- **Allowlist.** `GMAIL_OAUTH_TEST_USERS` (comma-separated, lowercased) is checked against the user's login email before starting and against the connected Gmail address at the callback (`GMAIL_NOT_ALLOWED`). Empty means everyone (fake mode, dev). A user outside the list sees the Gmail app-password preset.
- **Connect, state, reconnect** as §3.2, with `google` in the routes. Google's granular consent lets users untick `gmail.send`, which answers `SCOPE_MISSING`. The connection test is `users.getProfile` and `labels/INBOX`; no message is read or sent. The sync cursor seed is `{historyId}`. `external_account_id` is the normalised address.
- **Token refresh and health** as §3.2. Google usually does not rotate the refresh token. In testing mode Google's refresh tokens expire after 7 days, so partners reconnect weekly until the app is verified (V1); the Gmail button carries this notice.
- **Disconnect** crypto-shreds the tokens and calls Google's revoke endpoint once after commit, best effort, through the provider wrapper.
- **Sending (P3.4, ADR-0060).** `users.messages.send {raw, threadId}` (the thread id of the conversation for follow-ups), one attempt; the lookup is `users.messages.list q=rfc822msgid:`. Not found after a crash → `SENT` with `delivery_unconfirmed`. Inbox sync in P3.6.

## 4. Outbound pipeline

```mermaid
flowchart LR
    d["Approved draft"] --> c["Compose MIME<br/>MimeBuilder"]
    c --> p{"SendPolicy<br/>last-mile checks"}
    p -- "block" --> sk["SKIPPED or STOPPED<br/>with reason"]
    p -- "allow" --> r["Reserve email allowance<br/>usage_records EMAIL_SENT RESERVED"]
    r --> s["MailboxProvider.send"]
    s -- "ok" --> ok["email_messages SENT<br/>email_events SENT<br/>settle allowance<br/>next step scheduled"]
    s -- "transient" --> rt["retry policy send<br/>release allowance"]
    s -- "permanent" --> pf["FAILED, map error<br/>release allowance"]
    s -- "auth or throttle" --> mp["Mailbox PAUSED or DISCONNECTED<br/>release, reschedule"]
```

### 4.1 `SendPolicy` (deterministic last-mile checks)

All must pass **immediately before** the provider call, in the same process, reading fresh DB state:

| # | Check | Block reason |
|---|-------|-------------|
| SP-01 | Workspace status ∈ {`TRIALING`, `ACTIVE`} (or `PAST_DUE` within grace) and standing ≠ `SUSPENDED` | `WORKSPACE_BLOCKED` |
| SP-02 | Global, workspace and mailbox kill switches off | `KILL_SWITCH` |
| SP-03 | Campaign `ACTIVE` and enrollment `ACTIVE` | `NOT_ACTIVE` |
| SP-04 | No inbound reply on the thread or from the contact since enrollment (DB check, independent of AI). As built (ADR-0063): only inbound `REPLY` or `UNSUBSCRIBE` messages count (or rows with no kind); bounces and auto-replies never do | `REPLIED` |
| SP-05 | Recipient email not suppressed (email hash) and domain not suppressed | `SUPPRESSED` |
| SP-06 | Contact `email_status = VALID` (or `CATCH_ALL` with campaign opt-in and the 10% cap) and verified within 60 days | `EMAIL_NOT_SENDABLE` |
| SP-07 | Country policy allows (including attestations) | `COUNTRY_POLICY` |
| SP-08 | Draft `APPROVED`, draft content hash unchanged since approval, `fact_ids` still exist | `DRAFT_NOT_APPROVED` |
| SP-09 | Workspace physical address and privacy-notice URL present (footer renderable) | `FOOTER_INCOMPLETE` |
| SP-10 | Mailbox `CONNECTED`, sent today < effective cap, within send window | `MAILBOX_CAPACITY` (reschedule) |
| SP-11 | Monthly email allowance available (reservation succeeds) | `EMAIL_LIMIT_REACHED` (pause campaign) |
| SP-12 | Trial limits (25/day, 100 total) if trialing | `TRIAL_LIMIT` |
| SP-13 | Launch approval satisfied (campaign approved if `launchRequiresApproval` and the creator is a Member) | `APPROVAL_MISSING` |

Every evaluation result is logged (check id + outcome, no PII). Blocks increment `email_send_blocked_total{reason}`.

**As implemented (P3.4, ADR-0060):**
- `evaluateSendPolicy` (`email-engine/domain/send-policy.ts`) runs the checks in table order inside the claim transaction of `OutboundSender`, with the recipient and mailbox rows locked; only an allowed result (a branded `AllowedSend`) can reach the provider call. The engine loads workspace, kill switch, suppression, mailbox and allowance state itself; the campaign source (`OutboundSource`) supplies campaign, enrollment, reply, email, country, draft, approval and window facts.
- SP-02 is the global switch `OUTREACH_SENDING` (default on in fake mode, off in real mode until P3.5). Workspace and mailbox switches are P3.5.
  **As built in P3.5 (ADR-0062):** SP-02 reads the `kill_switches` table fresh in the claim (`SENDING_GLOBAL`, `SENDING_WORKSPACE`, `SENDING_MAILBOX`; `OUTREACH_SENDING=off` counts as global) and holds the send 15 min (`SP-02:KILL_SWITCH:{GLOBAL|WORKSPACE|MAILBOX}`). SP-01 for a SUSPENDED workspace pauses the campaign (`WORKSPACE_SUSPENDED`); `campaign-auto-pause-resume` resumes it once standing is no longer SUSPENDED. RESTRICTED halves each mailbox's effective cap in SP-10 and in the scheduler (`standingDailyCap`).
- SP-06 stale (verified more than 60 days ago) holds the send and re-verifies through `VerificationService.ensureFresh` when auto-verify is on (else a 6 h hold); the catch-all cap is 10% of the campaign's sends today.
- Block actions (ADR-0060 §5): `REPLIED` → enrollment `REPLIED`; `SUPPRESSED`, `COUNTRY_POLICY` and a non-sendable address stop the enrollment; daily caps and the trial day limit hold until the next UTC day; `EMAIL_LIMIT_REACHED` and the trial total pause the campaign (`EMAIL_LIMIT_REACHED`, resumed by `campaign-auto-pause-resume`, ADR-0062); the other blocks hold and retry (no pause until Resume exists in P3.5). Every block clears the slot and writes `campaign_recipients.last_block_reason` (for example `SP-05:SUPPRESSED`) and `last_block_at`.
- Rule 11 is enforced by a dependency-cruiser rule (only `outbound-sender.ts` imports `mailboxes/sending.ts`) and `send-path.architecture.test.ts`.

### 4.2 MIME composition (`MimeBuilder`)

| Header | Value |
|--------|-------|
| `From` | `"{display_name}" <{mailbox.email_address}>`. The display name is sanitized (no CR/LF, no quotes or angle brackets, ≤ 64 chars) |
| `To` | Exactly one recipient (the contact) |
| `Subject` | Draft subject. CR/LF rejected (header injection, TM-11). RFC 2047 encoded if non-ASCII |
| `Message-ID` | `<{uuidv7}.{base32(enrollmentId:stepId hash)}@{sender-domain}>`, generated **before** sending and stored first (ADR-0023) |
| `In-Reply-To`, `References` | Previous message IDs in the enrollment thread, for `REPLY_IN_THREAD` steps |
| `List-Unsubscribe` | `<https://links.<domain>/u/{token}>, <mailto:{sender}?subject=unsubscribe>` |
| `List-Unsubscribe-Post` | `List-Unsubscribe=One-Click` |
| `X-LGA-Ref` | Opaque HMAC of `messageId`, used only to recognise our own messages in sync. No PII |
| `MIME-Version`, `Content-Type` | `multipart/alternative`: `text/plain; charset=utf-8` (primary) + minimal `text/html` (paragraphs, links, signature, no images, no tracking) |

**Footer** (both parts, appended by the builder, not by AI): sender company legal name and physical address, "Why am I receiving this?" link → privacy notice URL, unsubscribe link.

The mailto unsubscribe goes to the **sender's own mailbox**, so no inbound mail infrastructure is needed. Inbound processing recognises it deterministically (§7.3).

### 4.3 Provider result mapping

| Provider signal | Classification | Action |
|-----------------|---------------|--------|
| SMTP 2xx / Graph 202 / Gmail 200 | Sent | Persist `SENT` |
| SMTP 421, 450, 451, 452 / Graph 429, 503 / Gmail 429, 5xx | Transient | Retry (`send` policy). After 3 attempts, `FAILED` + reschedule next window |
| SMTP 535 / IMAP `AUTHENTICATIONFAILED` / OAuth `invalid_grant` / Graph 401 | Auth | Mailbox `DISCONNECTED` (`AUTH_FAILED`, shown as "Reconnect needed"), mailbox owner and workspace Owner notified |
| SMTP 550 5.7.x policy, Gmail `rateLimitExceeded` / "daily sending quota", Graph `ErrorSubmissionQuotaExceeded` | Throttle or reputation | Mailbox `PAUSED` (`THROTTLED`) for 24 h (`health.pausedUntil`; the `mailbox-throttle-resume` reconciler resumes it), alert the owner |
| SMTP 550 5.1.1 at submission (some servers check synchronously) | Hard bounce | As a DSN hard bounce (§7.2) |
| Other 5xx | Permanent | `FAILED` with code, no retry |

**As implemented (P3.4, ADR-0060):** the provider is called once (`ProviderOperation.maxAttempts: 1`). No reply after DATA, a timeout or network failure without an answer, an unreadable 2xx and anything unexpected are **Uncertain**: the message stays `SENDING` and `email-send-stuck` decides from the Sent-folder lookup (ADR-0023). Transient failures mark the message `FAILED`, release the allowance and hold the lead 15 min; the tick schedules it again with a new message row and Message-ID. A synchronous hard bounce adds the `HARD_BOUNCE` suppression and moves the enrollment to `BOUNCED` (contact `INVALID` and DSN parsing in P3.5). Permanent → enrollment `STOPPED` (`send_failed`).

## 5. Unsubscribe tokens (ADR-0024)

```
token = "k" + keyId + "." + base64url(payload) + "." + base64url(HMAC_SHA256(key[keyId], payload)[0:16])
payload = { v:1, w: workspaceId, c: contactId, m: campaignId, t: issuedAtEpochSeconds }
```

- Verification: parse, look up `keyId` in `UNSUBSCRIBE_TOKEN_KEYS`, constant-time compare, and check `v`. There is **no expiry** (CAN-SPAM requires at least 30 days, and we keep them valid forever). Rotation adds a new key id while old ids stay valid for verification.
- `POST /u/:token` upserts `suppressions (workspace_id, email_hash, reason UNSUBSCRIBED)`, stops all live enrollments for the contact in that workspace, writes an `email_events UNSUBSCRIBED` row and an audit entry. It is idempotent and returns 200 even if already unsubscribed.
- The page shows only the sender company name, never the contact's email. Unsubscribe isn't reversible from the page.

**As implemented (P3.5, ADR-0062):**
- The API serves `/u/:token` outside `/api/v1` (links host and app host). `GET` renders a confirmation page with one button and changes nothing (link scanners); `POST` applies it. A body of `List-Unsubscribe=One-Click` (or multipart) records `ONE_CLICK`, the form records `LINK`. Invalid tokens get a 400 page; valid ones always 200. No scripts; CSP `default-src 'none'`, `no-store`, `noindex`, `no-referrer`.
- `UnsubscribeService` (compliance) in one transaction: contact row locked, `SuppressionWriter.protect(UNSUBSCRIBED)` (upgrades a weaker row, never downgrades; protected rows can't be removed), one `unsubscribes` row per workspace, contact and campaign, the opt-out participants (campaigns: live enrollments → `UNSUBSCRIBED`, drafts superseded, slots released; email-engine: a `message_events UNSUBSCRIBED` row), audit `contact.unsubscribed`.
- The token never reaches logs: API request logs and the nginx access log show `/u/[token]`.

## 6. Reply composition from the inbox

Inbox replies use the same `MimeBuilder` and a reduced `SendPolicy` (SP-01, SP-02, SP-05, SP-09 footer not required for 1:1 replies, mailbox connected). They require `inbox.reply` permission, are threaded, and are **always** user-initiated (an AI suggestion is never auto-sent, see doc 15 AIC-ACT).

**As built (P4.2, ADR-0066):** `OutboundSender.sendReply` shares the claim, delivery and stuck-send code with campaign emails and reads the reply through the `REPLY_SOURCE` port. `evaluateReplyPolicy` runs SP-01, SP-02 (including `OUTREACH_SENDING`), SP-05 for the recipient and the contact, and the connected part of SP-10. No footer and no `List-Unsubscribe`; signature and threading headers stay. A reply counts in the mailbox's daily total but is never blocked by the cap, and writes no campaign `SENT` event. `messages_reply_once_key` allows one live message per reply; a hard bounce suppresses the address.

## 7. Inbound pipeline

```mermaid
flowchart TB
    sync["inbox.sync<br/>provider cursor"] --> norm["Normalize<br/>mailparser, size cap 2 MB"]
    norm --> dd{"Already stored?<br/>mailbox_id + rfc_message_id"}
    dd -- "yes" --> skip["Skip"]
    dd -- "no" --> typ{"Deterministic type"}
    typ -- "DSN multipart/report<br/>or MAILER-DAEMON" --> bounce["Bounce parser<br/>RFC 3464"]
    typ -- "Auto-Submitted, X-Autoreply,<br/>Precedence bulk/auto_reply" --> auto["Auto-reply"]
    typ -- "Subject 'unsubscribe' to our<br/>List-Unsubscribe mailto" --> unsub["Unsubscribe"]
    typ -- "other" --> human["Candidate human reply"]
    bounce --> match["Thread matcher"]
    auto --> match
    unsub --> match
    human --> match
    match --> persist["email_messages INBOUND<br/>email_threads update"]
    persist --> stop["Deterministic stop<br/>enrollment REPLIED/BOUNCED/UNSUBSCRIBED"]
    persist --> cls["reply.classify job<br/>human and auto-reply only"]
```

**As built (P3.6, ADR-0063):** sync, parsing, typing and storage live in `email-engine`; reading is `MailboxReader` in `mailboxes` (the only writer of `inbox_connections`); campaign effects go through the `INBOUND_EFFECTS` port (`CampaignsInbound`). The tables are `messages` (not `email_messages`) and `conversations` (not `email_threads`). Each stored message gets `messages.inbound_kind` (`REPLY`, `AUTO_REPLY`, `OUT_OF_OFFICE`, `BOUNCE`, `UNSUBSCRIBE`) and `messages.attachments` (metadata only). Read failures are kept in `inbox_connections.sync_failures`, `sync_retry_at` and `sync_error_code`. The typing order is: (1) a delivery report or a MAILER-DAEMON/postmaster sender → `BOUNCE` (bounce wording in a person's message stays a reply, TM-07); (2) subject "unsubscribe" (our mailto) → `UNSUBSCRIBE`; (3) auto-reply headers (`Auto-Submitted` ≠ no, `X-Autoreply`, `X-Autorespond`, `X-Autogenerated`, `Precedence: auto_reply`) or an auto-reply subject → `OUT_OF_OFFICE` when an out-of-office phrase (English, German, French, Spanish, Dutch) is in the subject or the first 2,000 characters, else `AUTO_REPLY`; (4) `Precedence: bulk|list|junk` or `List-Id` → `AUTO_REPLY`; (5) anything else → `REPLY`. `reply.classify` is Phase 4; nothing is classified by AI yet.

- **REPLY** stops **every** live enrollment of the contact in the workspace, even when no thread matches (owner decision 2026-12-12): `REPLIED` when we emailed it, else `STOPPED` (`replied`); drafts superseded, unclaimed slots released, one `REPLIED` event on the last step sent. The reply and the send claim lock the same recipient row.
- **OUT_OF_OFFICE** (rule-based, owner decision 2026-12-12) pauses an `ACTIVE` lead until the return date (ISO, numeric day-first and month-name dates in the five languages; the latest date within a year; the day after an "until" word), clamped to [tomorrow, +30 days], or +7 days when no date is found. `campaign_recipients.paused_until` and `next_action_at` hold it; a second notice moves it. The minute scheduler tick resumes it in Active campaigns. Other auto-replies are stored only and neither stop nor pause.
- **UNSUBSCRIBE** (the `List-Unsubscribe` mailto) is deterministic: `UnsubscribeService.applyInTx` with method `MAILTO`, the same protected suppression, opt-out participants and audit as the link.
- **BOUNCE** calls `BounceProcessor.recordDsn` after commit for each recipient block × original Message-ID (at most 5).
- SP-04 counts only inbound `REPLY` and `UNSUBSCRIBE` messages (or rows with no kind). Bounces and auto-replies never block as "replied".

### 7.1 Sync per provider

| Provider | Cursor | Batch | Notes |
|----------|--------|-------|-------|
| IMAP | `UIDVALIDITY` + last UID (INBOX) | ≤ 200 messages per run | A `UIDVALIDITY` change triggers a resync from `SINCE now−3 days` |
| Graph | `deltaLink` (Inbox) | page size 50 | `410 Gone` triggers a resync from `receivedDateTime ge now−3d` |
| Gmail | `historyId` | `history.list` with `messageAdded` | `404` (expired history) triggers a resync from `newer_than:3d` |

Sync runs in system context with the mailbox's `workspace_id` set, holds a per-mailbox lock (`lock:sync:{mailboxId}`, TTL 5 min), and updates `last_synced_at` and the cursor in one transaction after persisting messages.

**As built (P3.6, ADR-0063):** all three providers return raw MIME, parsed by `mailparser`. Only INBOX is read; our own copies (a top-level `X-LGA-Ref` or a From equal to the mailbox address) are skipped, and replays are skipped by the `(workspace, mailbox, rfc_message_id)` key. There is no historical import:
- **IMAP**: the first sync starts at the current `UIDNEXT`, then `UID SEARCH uid n:*` on a read-only INBOX lock. The cursor is `{inbox: {uidValidity, uidNext}, sentFolder}`.
- **Graph**: `mailFolders/inbox/messages/delta` (page size 50). The first cursor is `{since}`, a delta query filtered on `receivedDateTime ge since`; then `{nextLink}` or `{deltaLink}`. Bodies from `messages/{id}/$value`.
- **Gmail**: `users.history.list` (`messageAdded`, `labelId=INBOX`); the first sync takes the profile's current `historyId`. A `404` resyncs with `messages.list?q=in:inbox newer_than:3d` (up to 200). Bodies from `messages.get?format=raw`.
- Messages over 2 MB are read as headers only (Graph `internetMessageHeaders`, Gmail `format=metadata`, IMAP the first bytes).
- `inbox.sync` reads up to 4 × 50 messages per run, processes each in its own transaction and commits the cursor after each read; a processing failure leaves the cursor before the failed message. A read failure sets `sync_failures`, `sync_error_code` and `sync_retry_at` (3 min, doubling, capped at 60 min); success resets them. An OAuth auth failure retries once with a refreshed token, then disconnects through the status machine; other errors never change the mailbox status.

### 7.2 Bounce parsing

- `multipart/report; report-type=delivery-status`: parse `Final-Recipient`, `Action`, `Status`. Status `5.x.x` is **HARD** and `4.x.x` is **SOFT**. Original `Message-ID` from the `text/rfc822-headers` part links it to our message.
- No DSN structure but sender is `MAILER-DAEMON`/`postmaster`: use heuristic patterns (a 5.1.1-style code in the body), with low confidence → soft. A heuristic match **never** suppresses by itself without the recipient matching one of our sent recipients.
- Hard bounce: suppress (`HARD_BOUNCE`), set contact `email_status=INVALID`, enrollment `BOUNCED`, event. Soft: retry the step once after 24 h, then `FAILED` (PRD SND-06).
- Campaign auto-pause at > 3% hard bounces over the last 100 sends. Mailbox auto-pause at > 5% over 7 days.

**As implemented (P3.5, ADR-0062):** `BounceProcessor` (email-engine) handles the synchronous SMTP 5xx result and the DSN hook `recordDsnBounce` that inbox sync (P3.6) will call after parsing; MIME parsing itself lands with P3.6. `classifyDsnStatus` maps `5.x.x` → HARD, `4.x.x` → SOFT, `delayed`/`relayed` → ignored. A hard bounce writes the event, the `HARD_BOUNCE` suppression, `email_status=INVALID` (`EmailStatusWriter`) and enrollment `BOUNCED`. The first soft bounce for a step marks the message `FAILED` (`SOFT_BOUNCED`) and sends the step once more after 24 h; a second stops the lead (`soft_bounce_failed`). The campaign pauses (`BOUNCE_THRESHOLD`, never auto-resumed; an Owner or Admin resumes) when hard bounces exceed 3% of its last ≤ 100 attempts from 20, or reach 4 at any volume (owner decision 2026-12-11); the Owner, Admins and creator get `campaign.auto_paused`.

**As built (P3.6, ADR-0063):** inbox sync parses DSNs and calls `BounceProcessor.recordDsn` after the message commits, once per recipient block × original Message-ID (at most 5). A report without RFC 3464 structure (heuristic, from a MAILER-DAEMON/postmaster sender) counts only for a `5.x.x` status without delay wording, and then only as a **soft** bounce: a delayed message may still arrive, and a retry would send it twice. Bounce wording in a person's message is a reply, not a bounce.

### 7.3 Thread matching (in order)

1. `In-Reply-To` or any `References` id equals one of our `rfc_message_id`s for this mailbox.
2. Provider thread id (Gmail `threadId`, Graph `conversationId`) equals a stored thread.
3. `X-LGA-Ref` echoed in quoted headers (rare).
4. Sender email equals a contact with a live or recent (≤ 30 days) enrollment from this mailbox **and** the normalized subject matches (`Re:`/`AW:`/`RE:` stripped).
5. Otherwise the message is stored as **unmatched** in the "Other" inbox view (INB-01 AC2) and never dropped.

**Deterministic stops** (doc 15 AIC-ACT-REPLY): any matched inbound message that isn't an auto-reply or bounce stops the sequence (`REPLIED`) **before and regardless of** AI classification. Unsubscribe mailto replies suppress immediately.

**As built (P3.6, ADR-0063):**
- Rule 3 looks for one of our Message-IDs (`<{uuid}.{tag}@domain>`) quoted in the body. `X-LGA-Ref` is an HMAC and can't be reversed, so it is not used for matching; a top-level `X-LGA-Ref` marks our own message, which is skipped.
- Rule 5: an unmatched message starts a new `conversations` row, linked to the sender when they are a contact of this workspace, else with no contact (the Phase 4 "Other" view).
- The matched thread's contact is the person, so a colleague answering on the thread counts. Contacts are looked up in the mailbox's workspace only.
- A human reply stops every live enrollment of the contact in the workspace, matched or not (owner decision 2026-12-12). The Phase 4 classifier may refine `REPLY` later; it never undoes a stop.

### 7.4 HTML sanitization for display

`sanitize-html` / DOMPurify (server-side, jsdom) allowlist: `p, br, div, span, a[href], b, strong, i, em, u, ul, ol, li, blockquote, table/tr/td/th, img[src→data-lga-src,alt,width,height], h1–h4, pre, code, hr`. Only `https:`/`mailto:` links. All `style` attributes are stripped except a safe subset (`color, background-color, text-align, font-weight`). `<style>`, `<script>`, `<iframe>`, `<form>`, `<object>`, `on*` attributes and `javascript:`/`data:` URLs (except images) are removed. Bodies over 512 KB are truncated with a note. The original raw MIME isn't stored (size and PII minimization). Only parsed text and sanitized HTML are kept.

**As built (P3.6, ADR-0063):** `sanitize-html` (on `htmlparser2`) applies this allowlist server-side before storage; DOMPurify is not used (it would need jsdom at runtime). Images move to `data-lga-src`; links keep only `https:` and `mailto:` with `rel="noopener noreferrer nofollow"`. Attachments are never stored: `messages.attachments` keeps name, type and size only. A message without a Message-ID gets `<{sha256(raw), 40 hex}@lga.invalid>`.

## 8. Deliverability controls (summary)

| Control | Default | Source |
|---------|---------|--------|
| Mailbox daily cap | 30 (warning above 50, max 100) | MBX-05 |
| Ramp-up | 5/day, +3/day until cap | MBX-05 |
| Minimum spacing | 120 s, randomized ×1–2.5 | §6 of 06 |
| Send window | Mon–Fri 09:00–17:00 recipient time | CAM-06 |
| Catch-all share | Off, or ≤ 10% of daily volume | ENR-02, CAM-02 |
| Campaign auto-pause | > 3% hard bounces over the last 100, from 20 sends; or 4 hard bounces (ADR-0062) | SND-06 |
| Mailbox auto-pause | Throttle (24 h), auth errors (`DISCONNECTED`), > 5% hard bounces over 7 days from 20 sends (a person resumes) | MBX-06, ADR-0053 |
| Workspace flag | > 5% bounces or > 1% unsubscribes over 7 days, from 50 sends → standing `WARNING` (`workspace-standing-flag`, ADR-0062) | SA-02 |
| Content | Plain-text-first, no images or attachments, no tracking by default, lint | CAM-05 |

## 9. Sending-domain DNS checks

| Record | Check | Pass criteria |
|--------|-------|---------------|
| SPF | `TXT` at domain starting `v=spf1`. Recursive include resolution with a 10-lookup limit | Exactly one SPF record, includes the mailbox provider (`_spf.google.com`, `spf.protection.outlook.com`, the SMTP host's documented include, or the host's IP/`a`/`mx` mechanism) and doesn't end in `+all` |
| DKIM | `TXT` at `{selector}._domainkey.{domain}` for known selectors (`google`, `selector1`, `selector2`, `default`, `s1`, `s2`, `k1`, plus the preset's selectors, e.g. Hostinger's `hostingermail-a/-b/-c`, and user-entered) | At least one valid `v=DKIM1` key with `p=` non-empty. Empty keys elsewhere (rotation slots) don't fail a domain whose live key resolves; if a selector's lookup failed and no key was found, the result is Unknown, not Fail |
| DMARC | `TXT` at `_dmarc.{domain}` | Exists with `v=DMARC1` and a `p=` tag. `p=none` passes with an advisory to tighten later |
| MX | `MX` records | Present (needed for replies) |

DNS lookups use Node's resolver with two tries per query (4 s, then 8 s; a cold DKIM record behind a CNAME often misses the first), through the system resolver or the servers in `MAIL_DNS_SERVERS` (for local resolvers that drop large UDP answers), are cached 10 min in Valkey, and results are stored in `sending_domains.check_details` with copy-paste fix instructions per DNS host in the UI. Consumer domains (gmail.com, outlook.com, …) are "managed by" the provider and pass. `readyToSend` = SPF, DKIM and DMARC pass; the campaign launch check (P3.4) reads it. Checks run after connect, on Re-check, and daily through the `sending-domain-dns-due` reconciler (ADR-0053 §7).

## 10. System mail

- Templates are React Email or MJML compiled at build time, plain-text alternative included, rendered with escaped variables only.
- Sent via the `notify.email` job. Failures retry with the `standard` policy.
- SES bounces and complaints (SNS) or Resend webhooks go through `/webhooks/ses|resend`. A hard bounce marks `users.email_bounced_at` and stops non-critical notifications to that user.
- No marketing email from the platform in MVP. If added later, it uses a separate subdomain and consent flags.

## 11. Testing

- Local: **Mailpit** (SMTP + web UI) for system and outreach mail. **GreenMail** container for IMAP sync tests.
- Fixture corpus: real-world DSNs (Gmail, Outlook, Exchange, Postfix), auto-replies in 5 languages, mailto unsubscribes, and HTML emails with malicious payloads (XSS vectors) for sanitizer tests.
- Contract tests for Graph and Gmail adapters use recorded responses.
- Gate 3 dogfood campaign (ROADMAP Phase 3) across real SMTP and Microsoft mailboxes.
