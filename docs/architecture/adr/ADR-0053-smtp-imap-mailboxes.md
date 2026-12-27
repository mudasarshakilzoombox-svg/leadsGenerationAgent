# ADR-0053: SMTP/IMAP mailboxes, sending-domain DNS checks, limits and ramp-up, health and auto-pause (P3.1a)

- **Status:** Accepted · **Date:** 2026-12-05
- **Implements:**
  - PRD MBX-02 (SMTP/IMAP connect with presets, tested before storing, specific errors, write-only passwords);
  - MBX-04 (SPF, DKIM, DMARC and MX checks with fix steps per DNS host);
  - MBX-05 (daily limit, spacing, ramp-up, the acknowledgement above 50 a day);
  - MBX-06 (health, automatic pause and disconnect, notifications).
- **Amends:**
  - ARCHITECTURE §4 (the `mailboxes` module);
  - 07-email-infrastructure §3 and §4.3;
  - 06-background-jobs §2;
  - DATABASE_DESIGN §5.4 (tables as implemented);
  - SECURITY §6 (an authentication failure leads to `DISCONNECTED`);
  - INTEGRATIONS §6 (ports, presets, least-privilege OAuth scopes for P3.1b).
- **Out of scope:**
  - Microsoft 365 and Gmail OAuth with token refresh (MBX-01, MBX-03): this is step P3.1b.
  - The test send and sending itself (P3.4).
  - Inbox sync (P3.6).
  - The per-mailbox kill switch (SA-03, Phase 6).
  - The in-app bell (Phase 4).
  - Paid extra mailboxes (Phase 5).

## Context

The schema already had `inbox_connections`, `sending_domains` and `provider_connections` (with encrypted credentials). The permissions (`mailboxes.connect_own`, `mailboxes.manage_all`, `sending_domains.manage`) and the plan limits (`mailboxes`, the 30/50/100 daily limits) were also in place. What was missing:
- a module, a mail adapter, a DNS check and any jobs;
- the Channels page showed mailboxes read-only, with "Connect mailbox" and "Check DNS" as Coming soon.

The docs named the tables `mailboxes` and `integration_connections`, and disagreed with each other on the status after an authentication failure: SECURITY §6 said `ERROR`, 07 §4.3 said reconnect needed.

The owner decided, on 2026-12-05:
- split P3.1 into SMTP/IMAP (this step) and OAuth (P3.1b);
- add `imapflow`, `smtp-server` (dev only) and a pinned GreenMail container (dev and CI);
- treat consumer domains (gmail.com, outlook.com, …) as managed by the provider;
- use least-privilege OAuth scopes in P3.1b.

## Decision

### 1. Module, tables and ownership

**The `mailboxes` module.** A new module, `packages/core/src/modules/mailboxes`, owns `inbox_connections` and `sending_domains`. The names follow the schema (ADR-0033), not the overview docs. `members.service.ts` keeps its existing write on member removal: it pauses the mailbox with `OWNER_REMOVED`. That moves behind the module in P3.1b.

**Credentials stay in `provider_connections`** (owned by `integrations`), with `category = MAILBOX` and provider `smtp_imap`, through a small public `MailboxCredentials` service with five operations:
- `create`: seals `{v: 1, password}` with `CredentialVault` (FieldCrypto, AAD = workspace + row + column), so key rotation already covers it;
- `open`;
- `replace`;
- `recordTest`;
- `revoke`: crypto-shreds the row (ciphertext set to null, status `REVOKED`).

The server settings (`{preset, smtp, imap, username}`) are kept in `provider_connections.config`.

**No password hint.** `secret_hint` stays null for passwords, because the last characters of a password are part of the secret (MBX-02 AC3). The API never returns any part of it.

### 2. Connecting (MBX-02)

**Presets.** The presets are a constant in `@lga/contracts`: Gmail/Google Workspace, Outlook.com, Zoho, Hostinger, Fastmail and generic. Each carries:
- the hosts and ports;
- whether an app password is needed, with the help steps;
- whether sent mail is saved;
- the SPF include and the DKIM selectors.

Outlook.com carries a notice that Microsoft is retiring passwords and recommends Microsoft sign-in (P3.1b).

**Connection rules.**
- SMTP uses 465 (TLS) or 587 (STARTTLS); IMAP uses 993 (TLS) or 143 (STARTTLS).
- Other ports are allowed, but TLS or STARTTLS is always required, with the certificate verified and TLS 1.2 or later.
- There is no plaintext fallback.

**Order of steps:**
1. duplicate check (409 `DUPLICATE`);
2. plan pre-check (402);
3. the test (SMTP and IMAP in parallel, one 15-second deadline);
4. one transaction under the `mailboxes` limit advisory lock: recount, create the credentials, upsert the sending domain, create the inbox row (`CONNECTED`, ramp-up started), audit `mailbox.connected`;
5. after commit, enqueue `domain.dns-check`.

**What the IMAP test stores.** It reads UIDVALIDITY and UIDNEXT of INBOX and finds the `\Sent` folder. These are stored as the sync cursor, so sync (P3.6) starts at the moment of connecting.

**Failures.** A failure answers 422 with a pointer to the field to fix (`/password`, `/smtp/host`, `/imap/port`, …). The codes are `AUTH_FAILED`, `APP_PASSWORD_REQUIRED`, `TLS_ERROR`, `HOST_UNREACHABLE`, `HOST_NOT_ALLOWED`, `TIMEOUT` and `UNKNOWN`. The mapping is pure, in `domain/mail-errors.ts`.

**No Idempotency-Key on connect.** The duplicate-address guard makes a retried connect safe.

**Same address in two workspaces.** The same address may be connected in two workspaces; the unique index is per workspace.

### 3. Host policy instead of the provider wrapper

**Mailbox servers are not providers.** Mailbox servers are the customer's own servers, so the SMTP and IMAP calls do not go through `ProviderCaller`. There is no shared circuit breaker, no metering and no provenance.

**The mail host policy.** It uses `checkHostname` and `resolvePublicAddresses` from `security/address-policy.ts` (ADR-0022):
- the connection goes to the resolved public IP, and the hostname is used for SNI and the certificate check;
- private, loopback and internal addresses answer `HOST_NOT_ALLOWED` (TM-06);
- DNS failures answer `HOST_UNREACHABLE`.

The policy is injected, so the adapter tests can reach loopback test servers.

**Rate limits.**
- Tests: 10 per minute per mailbox.
- Connects: 10 per minute per user.
- Domain re-checks: 6 per minute.

**Import restriction.** `nodemailer` and `imapflow` may be imported only by the mailboxes infrastructure and the system mailer (ESLint `no-restricted-imports`).

### 4. Statuses and automatic changes (MBX-06)

| Status | Shown as | Reasons |
|---|---|---|
| `CONNECTED` | Connected | — |
| `PAUSED` | Paused | `MANUAL`, `THROTTLED` (24 h, resumes by itself), `BOUNCE_RATE` (a person resumes), `OWNER_REMOVED` |
| `ERROR` | Error | `CONNECTION_FAILED`: a recheck could not reach the server; the password may still be fine |
| `DISCONNECTED` | Reconnect needed | `AUTH_FAILED`: the server rejected the saved password. This corrects SECURITY §6 |

**The status machine.** The pure `mailboxStatusAfter(state, event)` decides every change. `MailboxStatusWriter` then:
- applies it with an update guarded by the current status;
- audits `mailbox.status_changed` with `{from, to, reason, automatic}`;
- after commit, sends the `mailbox.attention` email (ids only, through `NotificationDispatcher`) to the mailbox owner and the workspace Owner, for automatic changes into `PAUSED`, `ERROR` or `DISCONNECTED`.

**Bounce rate.** It counts hard bounces over 7 days: `BOUNCED` message events minus those with `metadata.bounceType = 'SOFT'`, divided by `SENT` events. It applies from 20 sends, and pauses the mailbox above 5%. The send engine (P3.4) must write `bounceType` on bounce events. Until P3.4 there are no events, so the rate is null.

**Manual actions.**
- A manual test emails no one, because the user is looking at the result.
- Pause and resume are refused (409) while the mailbox is `DISCONNECTED`. Reconnecting is the only way back.
- Reconnecting tests the new password first and keeps the old one if the test fails.
- Reconnecting a `DISCONNECTED` mailbox re-checks the plan limit.
- Disconnecting revokes the credentials, soft-deletes the row and frees the plan slot. It needs no re-authentication.

### 5. Limits and ramp-up (MBX-05)

**Ramp-up.** `rampUp = {startedAt, startLimit: 5, dailyIncrement: 3}` is set at first connect. The effective limit is `min(dailyLimit, 5 + 3 × whole days since start)` (06 §7). Reconnecting or changing the limit does not restart it.

**Daily limit.**
- Default 30, hard maximum 100.
- Above 50 the request needs `acknowledgeHighLimit: true`. The acknowledgement is audited as `mailbox.high_limit_acknowledged`; there is no new column.

**Spacing.** `minIntervalSeconds` is 60 to 3600 (default 120).

**The plan limit** counts mailboxes that are not deleted and not `DISCONNECTED`.

### 6. Sending-domain checks (MBX-04)

**Resolver.** A `MailDnsResolver` port. The real one uses `node:dns/promises` with a 5-second timeout, cached for 10 minutes in Valkey. The fake one serves fixtures in fake mode and tests.

**`DomainDnsChecker` rules.**
- **SPF:** exactly one record, no `+all`, at most 10 DNS lookups (counted by walking the includes, at most 12 fetches), and the provider's include present when the preset has one.
- **DKIM:** the preset's selectors, the common selectors and the workspace's extra selectors.
- **DMARC:** a record present. `p=none` passes with an advisory.
- **MX:** records present.

**Consumer domains** short-circuit to "Managed by Google/Microsoft/…" and count as passing.

**What is stored:** the statuses, `dmarc_policy`, `check_details` (found records, problems and advisories, `managedBy`, `preset`, `schemaVersion: 1`) and `last_checked_at`.

**Ready to send.** `readyToSend` means SPF, DKIM and DMARC all pass. P3.4's launch check reads it.

**Fix steps.** They come from a data table in contracts (`dns-guidance.ts`), per record and DNS host (Cloudflare, GoDaddy, Namecheap, Squarespace, Hostinger, other), with copy-paste values. A suggested SPF merges the provider include into the existing record.

**Who may re-check and edit.** Anyone with a mailbox on the domain (or `sending_domains.manage`) may re-check. Extra DKIM selectors are edited under `sending_domains.manage`. Both are audited.

### 7. Jobs and schedules

**Jobs.** Two jobs on the `maintenance` queue, IDs only:
- `domain.dns-check {sendingDomainId}`;
- `mailbox.health-check {mailboxId}`: logs in again, then evaluates bounces.

**Reconcilers instead of a 04:00 scheduler.** The daily checks come from three reconcilers in the existing 5-minute sweep:
- `mailbox-health-due` enqueues a check for each `CONNECTED` or `ERROR` mailbox not checked for 24 hours;
- `sending-domain-dns-due` does the same for domains;
- `mailbox-throttle-resume` resumes throttle pauses whose `health.pausedUntil` has passed (within 5 minutes of expiry).

Job ids are per mailbox or domain and per day, so overlapping sweeps do not duplicate work.

### 8. Permissions

| Who | What |
|---|---|
| Members (`connect_own`) | Connect, test, reconnect, edit, pause, resume and disconnect their **own** mailboxes (ownership is checked in the service) |
| Owners and Admins (`manage_all`) | The same on any mailbox |
| Read-only | See everything, change nothing |

The responses carry `canManage` and `canCheck`, so the UI shows only what the user may do. Connecting needs a verified email.

### 9. Tests and infrastructure

**Unit tests:** the domain rules (40).

**Adapter tests** against an in-process `smtp-server` (TLS, STARTTLS, auth and app-password failures, a self-signed certificate rejected) and GreenMail IMAPS (`greenmail/standalone:2.1.16`, in `compose.dev.yml` and the CI verify job).

**API integration tests (fake provider):**
- every route, plan limits, permissions per role;
- cross-tenant 404s;
- no password in any response or audit row.

**Worker integration tests:** the DNS job, auth failure → `DISCONNECTED` plus emails, and the throttle resume.

**Web tests:** the connect, settings, status and DNS states.

Mailpit is pinned (`axllent/mailpit:v1.34.1`).

## Consequences

- P3.4 builds sending on top of `MailboxProvider` (adding `send`), the effective limit, `readyToSend` and the status machine (`THROTTLED`, `BOUNCES` events). P3.6 starts sync from the stored cursor.
- P3.1b adds `MICROSOFT` and `GOOGLE` to the same port and UI, with the scopes `Mail.Send Mail.Read User.Read offline_access` and `gmail.send gmail.readonly`.
- Passwords can never be shown again; a wrong one is fixed by reconnecting.
- The daily checks run at most 5 minutes late and spread over the day instead of all at 04:00. That suits the single small server.
