# ADR-0054: Microsoft 365 and Gmail mailboxes through OAuth, with token refresh (P3.1b)

- **Status:** Accepted · **Date:** 2026-12-06
- **Implements:**
  - PRD MBX-01 (Microsoft 365 and Outlook.com through Microsoft Graph: connect, test, refresh, "Reconnect needed" with emails);
  - MBX-03 MVP (Gmail through Google OAuth for allow-listed test users; everyone else gets the app-password path);
  - MBX-06 for OAuth mailboxes (the daily health check, auto-disconnect on a refused sign-in);
  - WS-04 AC2 (a removed member's mailboxes are paused and handed to the Owner, through the mailboxes module).
- **Amends:**
  - ADR-0053 (the SMTP-only gates are removed; member removal moves behind the module);
  - 07-email-infrastructure §3.2 and §3.3;
  - INTEGRATIONS §6.2 and §6.3 (no `openid email` for Google);
  - 08-authentication (mailbox OAuth is separate from sign-in);
  - SECURITY §5 and §6 (token storage, refresh and revocation);
  - 06-background-jobs §2 (`mailbox.token-refresh` through a reconciler, not a 10-minute schedule);
  - DATABASE_DESIGN §5.4 and §5.8 (the `provider_connections` columns OAuth uses).
- **Out of scope:**
  - Sending, inbox sync and `findSentByMessageId` (P3.4, P3.6).
  - Gmail for everyone: Google verification and the CASA assessment (V1, MBX-03 AC2).
  - The in-app bell (Phase 4). Until then the in-app part of MBX-01 AC2 is the status on Channels.
  - "Its campaigns pause sending from it" arrives with sending in P3.4.

## Context

P3.1a (ADR-0053) built SMTP/IMAP mailboxes and left two "Coming soon" buttons in the connect dialog. The schema already had what OAuth needs in `provider_connections`: `scopes`, `external_account_id`, `external_account_email` and `token_expires_at`. No migration is needed.

The docs left several things open: which Google client to use, whether to ask for `openid email`, where the callback lives, how state is kept, and how refresh is scheduled. The owner decided on 2026-12-05 to use least-privilege scopes:
- Microsoft: `Mail.Send Mail.Read User.Read offline_access`;
- Google: `https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly`.

## Decision

### 1. Apps and configuration

Both the api and the worker read the OAuth app settings, because the worker refreshes tokens (`baseShape` in `config/env.ts`).

| Provider | App | Variables |
|---|---|---|
| Microsoft | The sign-in Entra app, with the delegated mail permissions added (LONG_LEAD_TASKS item 4) | `MS_OAUTH_CLIENT_ID`, `MS_OAUTH_CLIENT_SECRET` |
| Google | A separate client, so sign-in never depends on the mailbox app's verification state (LONG_LEAD_TASKS item 3) | `GMAIL_OAUTH_CLIENT_ID`, `GMAIL_OAUTH_CLIENT_SECRET`, `GMAIL_OAUTH_TEST_USERS` (comma-separated, lowercased) |

**When a provider is offered** (`GET /workspaces/:id/mailboxes/oauth/providers`):
- Fake mode: always (fake client `fake-mailbox-client`).
- Real mode: when the client ID and secret are set **and** the adapter is marked real (`realAdapter: true`), which happens after the owner runs `pnpm provider:check microsoft_graph|google_gmail`.
- Otherwise the button is visibly disabled ("not set up on this server yet").

**Gmail allowlist** (MBX-03 AC1). When `GMAIL_OAUTH_TEST_USERS` is empty, everyone is allowed (fake mode, dev). When set, it is checked twice: the user's login email before starting, and the connected Gmail address at the callback (`GMAIL_NOT_ALLOWED`). A user outside the list sees the Gmail app-password preset instead.

### 2. No `openid email` for Google

The mailbox address comes from Gmail `users.getProfile` and Microsoft's from Graph `/me?$select=id,mail,userPrincipalName` (User.Read). No ID token is involved, so openid-client is not used here. INTEGRATIONS §6.2 is corrected.

### 3. Routes

| Route | Guards | Behaviour |
|---|---|---|
| `GET /api/v1/workspaces/:workspaceId/mailboxes/oauth/providers` | TenantGuard | Which sign-in buttons to show, and whether Gmail is allowed for this user |
| `GET /api/v1/workspaces/:workspaceId/mailboxes/oauth/:provider/start?mailboxId=` | TenantGuard, `mailboxes.connect_own`, verified email | Sets the state cookie and redirects (302) to the provider. A refusal (plan limit, not allowed) redirects back with the result |
| `GET /api/v1/mailboxes/oauth/:provider/callback` | Session required (not `@Public`) | The workspace comes from the state. Membership and permission are checked again. Always clears the cookie |
| `GET /api/v1/mailboxes/oauth/fake/:provider` and `.../authorize` | `@Public`, fake mode only (404 otherwise) | A dev stand-in for the consent page: address, grant all / reading only / cancel / needs admin approval |

`:provider` is `microsoft` or `google`. The callback URIs are exact-match and must be registered in both consoles (LONG_LEAD_TASKS).

The outcome always redirects to `/{slug}/integrations?mailbox=<result>` on `APP_ORIGIN`. The page shows one toast and removes the parameter. The results are `connected`, `reconnected`, `STATE_INVALID`, `NOT_AVAILABLE`, `NOT_ALLOWED`, `MAILBOX_NOT_FOUND`, `CONSENT_DENIED`, `ADMIN_CONSENT_REQUIRED`, `SCOPE_MISSING`, `GMAIL_NOT_ALLOWED`, `ACCOUNT_MISMATCH`, `DUPLICATE`, `QUOTA_EXCEEDED`, `TEST_FAILED`, `RATE_LIMITED` and `OAUTH_FAILED` (`MAILBOX_OAUTH_RESULT_MESSAGES` in contracts).

### 4. State

- A signed `__Host-lga_mbx_oauth` cookie: HttpOnly, Secure, SameSite=Lax (the provider's top-level redirect must carry it), path `/`, 10 minutes. It is separate from the sign-in cookie.
- Signed with `SignedTokens` under its own key, HMAC(`SESSION_PEPPER`, `lga-mailbox-oauth-v1`).
- Payload `{p: provider, s: state, v: PKCE verifier, w: workspaceId, u: userId, h: HMAC of the session id, m?: mailboxId}`. PKCE is S256 for both providers.
- The callback rejects (`STATE_INVALID`) a missing, forged or expired cookie, a different provider, a `state` that does not match, another user or another session.

### 5. HTTP through the provider wrapper (rule 8)

- Two provider definitions, `microsoft_graph` and `google_gmail`: category `MAILBOX`, credential source `oauth` (`ProviderCaller` then requires the credential from the caller), not in the BYOK catalog.
- Hosts: `login.microsoftonline.com` and `graph.microsoft.com`; `oauth2.googleapis.com` and `gmail.googleapis.com`.
- `ProviderHttp` gains form-encoded bodies (`application/x-www-form-urlencoded`) and `auth: false` for the token endpoints. Form values (client secret, codes, tokens) are scrubbed from error messages.
- Code exchange (`oauth.code`), refresh (`oauth.refresh`), the API test (`mailbox.test`) and Google revoke (`oauth.revoke`) are `ProviderCaller` operations: metering in `provider_calls`, rate limit and circuit breaker apply.
- Error mapping (`oauthFailureKind`): `invalid_grant` and HTTP 401 → AUTH; `invalid_client` and `unauthorized_client` → BAD_REQUEST (a platform problem, not the user's); `temporarily_unavailable` → UNAVAILABLE; 429 → RATE_LIMITED.
- **Fakes at the HTTP level.** `FixtureTransport` routes with fixtures in `fixtures/providers/{microsoft_graph,google_gmail}/`. Fake codes and tokens are self-describing, `fake_<scenario>[_nosend]_<kind>.<hex address>.<nonce>`, with scenarios `ok`, `invalid` (`invalid_grant`), `ratelimited` and `down`. Fake mode therefore runs the real Graph and Gmail adapter code.

### 6. Connecting (MBX-01 AC1)

1. Exchange the code (PKCE verifier, exact redirect URI).
2. Check the granted scopes. A missing `Mail.Send` or `gmail.send` (Google's granular consent lets users untick it) answers `SCOPE_MISSING`.
3. The connection test: Graph `GET /me` and `GET /me/mailFolders/inbox`; Gmail `users.getProfile` and `labels/INBOX`. No message is read or sent: the granted scope proves send permission.
4. The Gmail allowlist check on the connected address.
5. A duplicate address in the workspace answers `DUPLICATE`; the plan limit answers `QUOTA_EXCEEDED`.
6. One transaction under the `mailboxes` limit advisory lock:
   - `MailboxCredentials.createOAuth` seals `{v: 1, accessToken, refreshToken}` with `CredentialVault` and sets `scopes`, `external_account_id` (the Graph user id; for Gmail the normalised address), `external_account_email` and `token_expires_at`;
   - the `inbox_connections` row with provider `MICROSOFT` or `GOOGLE`, ramp-up started;
   - the sending-domain upsert;
   - the sync cursor seed (`{historyId}` for Gmail, `{since}` for Microsoft), so sync (P3.6) never imports old mail;
   - audit `mailbox.connected` with the provider and the granted scopes (never tokens).
7. After commit, enqueue the DNS check.

Errors on the provider's page map to `ADMIN_CONSENT_REQUIRED` (Microsoft `AADSTS65001`, `AADSTS90094`, `AADSTS90095`, `AADSTS900941`, `consent_required`) and `CONSENT_DENIED` (`access_denied`).

### 7. Reconnect

Reconnect means consenting again with `m = mailboxId`.
- The account must be the same: the same external account id, or for older rows the same normalised address. Otherwise `ACCOUNT_MISMATCH`, and nothing changes.
- The tokens are replaced, `RECONNECTED` is applied, and the plan limit is checked again when the mailbox was `DISCONNECTED`.
- `managedMailbox` applies the same rules as other mailbox actions: a Member may reconnect only their own (`NOT_ALLOWED` otherwise); a mailbox of another workspace answers `MAILBOX_NOT_FOUND`.

### 8. Token refresh

- **Schedule.** The `mailbox-token-refresh-due` reconciler on the 5-minute sweep (the ADR-0053 pattern) finds active MAILBOX connections whose `token_expires_at` is within 15 minutes and enqueues `mailbox.token-refresh` on `maintenance`. The job id is `mbx-token`, the mailbox id, the expiry and the hour, so at most one per expiry and hour. 4 attempts, exponential backoff from 15 s. The payload carries ids only.
- **Concurrency.** The refresh runs under a Valkey lock per connection (`lock:mbx-token:<connectionId>`). The write is an optimistic update guarded on the old `token_expires_at`, so a parallel refresh never overwrites a newer token. A rotated refresh token is stored; Microsoft rotates it, Google usually does not.
- **Inline refresh.** A test or health check refreshes first when the token expires within 2 minutes. A test that gets AUTH refreshes once and retries.
- **A refused refresh** (`invalid_grant`, AUTH): the connection becomes `EXPIRED` (`last_error_code = PROVIDER_INVALID_GRANT`), the mailbox gets `AUTH_FAILED` → `DISCONNECTED` ("Reconnect needed"), and `mailbox.attention` emails go to the mailbox owner and the workspace Owner (MBX-01 AC2). An `EXPIRED` connection is not refreshed again until the user reconnects.
- **A transient error** keeps the token. The job retries, then the next sweep.
- **Google testing mode** issues refresh tokens that expire after 7 days. Partners reconnect weekly until the app is verified (V1). The Gmail button carries this notice.

### 9. Health (MBX-06)

The SMTP-only gates from ADR-0053 are removed: in the health service, the health reconciler's SQL filter, and the test action. OAuth mailboxes use `MailboxTokens.check`:

| Answer | Effect |
|---|---|
| 401/403, `invalid_grant` | `AUTH_FAILED` → `DISCONNECTED` |
| 429 | `PROVIDER_BUSY`: no status change (the health JSON is updated) |
| 5xx, timeout | `CONNECTION_FAILED` → `ERROR` |

`MailboxTestFailure.server` gains `oauth` and `api`, and `field` gains `account`. The `AUTH_FAILED` reason text is provider-neutral: "The provider no longer accepts the saved sign-in or password. Reconnect the mailbox."

### 10. DNS

`DomainDnsChecker` maps GOOGLE to the `gmail` preset and MICROSOFT to `outlook_com` (the SPF include and DKIM selectors). Consumer domains (gmail.com, outlook.com, …) still show as managed by the provider.

### 11. Disconnect

- The tokens are crypto-shredded as for SMTP.
- For Gmail, Google's revoke endpoint is called once after commit, best effort, through the wrapper.
- Microsoft has no per-app revoke for delegated tokens. The confirmation tells the user they can remove the app at myapps.microsoft.com (work) or account.microsoft.com (personal).

### 12. Member removal (WS-04 AC2)

The `OWNER_REMOVED` write that ADR-0053 left in `members.service.ts` moves to `MailboxOwnership.memberRemoved(tx, …)` in the mailboxes module. It runs in the same transaction; mailboxes does not import workspaces, so there is no cycle. For each of the removed member's mailboxes it:
- applies the status machine (audited; `DISCONNECTED` rows keep their status);
- hands the `inbox_connections` row and its `provider_connections` row (`MailboxCredentials.reassign`) to the Owner.

### 13. `provider:check`

`pnpm provider:check microsoft_graph|google_gmail` takes a short-lived access token for a test mailbox from the shell (`GRAPH_CHECK_TOKEN`, `GMAIL_CHECK_TOKEN`). It makes read-only calls (the account and the inbox) and prints pass/fail only, never the address. The token exchange and refresh are checked by the first real connect on staging. After both pass, `realAdapter` is set to true for that provider.

## Consequences

- Microsoft 365 is ready for the Gate 3 dogfood run once the owner adds the mail permissions to the Entra app, registers the callback URI and runs `provider:check`.
- Gmail works for up to 100 test users while the app is in testing mode, with a weekly reconnect.
- Tokens never leave `provider_connections` in plaintext: not in responses, jobs, logs or audit rows (tested).
- Refresh adds about one provider call per mailbox per hour, metered in `provider_calls`.
- The fake consent page lets e2e and local development run the whole flow without a provider.

## Alternatives considered

- **Reuse the Google sign-in client for Gmail.** Rejected: sign-in would then depend on the Gmail app's restricted-scope verification.
- **openid-client for the mailbox flows.** Rejected: there is no ID token to validate, and the token calls must go through the provider wrapper for metering and the circuit breaker.
- **A fixed 10-minute refresh schedule.** Rejected for the reconciler pattern: Postgres is the source of truth for which tokens are due, and a missed run is caught by the next sweep.
- **State in Valkey.** Rejected: a signed cookie needs no storage and is bound to the user and session.
