# Third-party Integrations

> Status: **Proposed. Awaiting approval.** Synced with PRD v2.0 on 2026-11-26 (startup defaults D2–D4, D8, D11).
> Provider names are **candidates**. Before building an adapter, confirm current API capabilities, pricing, rate limits and **terms of service** (especially data reuse, storage and resale clauses) and record the outcome in §10.
> Related: [ARCHITECTURE.md](ARCHITECTURE.md) §6.3 rule 5 · [SECURITY.md](SECURITY.md) §6

---

## 1. Integration Principles

> **Implemented 2026-12-01 (P2.1, [ADR-0044](architecture/adr/ADR-0044-provider-framework.md)):**
> - The wrapper is `ProviderCaller` in `packages/core/src/modules/integrations/` (not `platform/integrations`).
> - The breaker per provider is shared in Valkey and counts only 5xx, timeouts and network errors.
> - The rate limit is per (provider, key).
> - Metering goes to `provider_calls`; BYOK calls cost no credits, so there is no credit hook.
> - Provenance goes to `data_sources` through the `PROVENANCE_SINK` port.
> - BYOK keys go through `CredentialVault` and are tested before they are stored.
> - Fakes replay `packages/core/fixtures/providers/<provider>/*.json` through the real wrapper.
>
> **Implemented 2026-12-02 (P2.3, [ADR-0047](architecture/adr/ADR-0047-discovery-implementation.md)):** Hunter is the first discovery provider (company and people data, not only email finding).
>
> **Amended 2026-12-06 ([ADR-0055](architecture/adr/ADR-0055-platform-data-key.md)):** without a key of its own, a workspace uses our Hunter key (`HUNTER_API_KEY`). `DataProviderAccess` (integrations) decides BYOK, PLATFORM or none. Platform calls pass `ctx.platform` (only for providers with `platformFallback`), share the `'platform'` rate-limit bucket, and meter and record provenance with a null connection. They are charged through the credit ledger: 1 credit per contact found or company filled in.
> - Calls: `POST /v2/discover` (free company search: HQ country, industry mapped to Hunter's names, headcount, keywords, excluded domains; ≤ 100 per request, paging is paid-only), `GET /v2/domain-search` (1 Hunter search per domain: named people, `type=personal`, seniority and department), `GET /v2/account` (searches left). Revenue and technology filters are not used and are shown as notes.
> - Capability ports `companySearch`, `peopleAtDomain`, `searchQuota` on `ProviderAdapter`, in our taxonomy; `classifyFailure` maps Hunter's statuses (403 = rate limit, `no_discover_access` = plan-limited, 429 without Retry-After = searches used up).
> - Real mode stays off until the owner runs `HUNTER_CHECK_KEY=… pnpm provider:check hunter` (live shapes checked, redacted answers recorded with `--record`) and sets `realAdapter: true`.
>
> **Implemented 2026-12-04 (P2.6, [ADR-0050](architecture/adr/ADR-0050-enrichment-verification.md)):** enrichment and verification.
> - Hunter gains `emailFinder` (`GET /v2/email-finder`, 0–100 score kept as `email_confidence`) and `companyEnrichment` (`GET /v2/companies/find`; 404 = unknown company, not a failure). Both use the workspace's own key (0 credits).
> - **MillionVerifier** is the platform verifier (owner decision 2026-12-04): `GET /api/v3/?email=` per address and `GET /api/v3/credits` to test the key. The key is a query parameter (`authQuery`), redacted from URLs, error causes and logs. Platform keys come from `PLATFORM_CREDENTIALS` (`VERIFIER_API_KEY` in real mode); no workspace connection is needed. Real mode stays off until the owner runs `MILLIONVERIFIER_CHECK_KEY=… pnpm provider:check millionverifier`.
> - Single checks in rate-limited batch jobs for now; the bulk-file flow below (`verifyBatch`/`getBatch`) is deferred until volume needs it (ADR-0050 §3).
>
> **Implemented 2026-12-06 (P3.1b, [ADR-0054](architecture/adr/ADR-0054-oauth-mailboxes.md)):** OAuth mailboxes (§6.2, §6.3).
> - Provider keys `microsoft_graph` (hosts `login.microsoftonline.com`, `graph.microsoft.com`) and `google_gmail` (hosts `oauth2.googleapis.com`, `gmail.googleapis.com`): category `MAILBOX`, credential source `oauth` (`ProviderCaller` requires the credential from the caller), not in the BYOK catalog.
> - `ProviderHttp` gains form-encoded bodies and `auth: false` for the token endpoints; form values (client secret, codes, tokens) are scrubbed from error messages. Operations `oauth.code`, `oauth.refresh`, `mailbox.test` and `oauth.revoke` (Google) are metered in `provider_calls`.
> - Error mapping (`oauthFailureKind`): `invalid_grant` and 401 → AUTH; `invalid_client`, `unauthorized_client` → BAD_REQUEST (a platform problem); `temporarily_unavailable` → UNAVAILABLE; 429 → RATE_LIMITED.
> - Fakes work at the HTTP level: `FixtureTransport` routes with fixtures in `packages/core/fixtures/providers/{microsoft_graph,google_gmail}/`, so fake mode runs the real Graph and Gmail adapter code. Fake codes and tokens are self-describing, `fake_<scenario>[_nosend]_<kind>.<hex address>.<nonce>`, with scenarios `ok`, `invalid` (`invalid_grant`), `ratelimited` and `down`. A fake consent page (`/api/v1/mailboxes/oauth/fake/:provider`, fake mode only) stands in for the provider.
> - Real mode stays off until the owner runs `GRAPH_CHECK_TOKEN=… pnpm provider:check microsoft_graph` or `GMAIL_CHECK_TOKEN=… pnpm provider:check google_gmail` (a short-lived access token for a test mailbox; read-only calls for the account and the inbox; pass/fail only, never the address) and sets `realAdapter: true`. The token exchange and refresh are checked by the first real connect on staging.
>
> **Implemented 2026-12-12 (P3.6, [ADR-0063](architecture/adr/ADR-0063-inbox-sync.md)):** inbox reading for Graph, Gmail and SMTP/IMAP (§6.2 to §6.4).
> - Reading goes through `MailboxReader` in the mailboxes module. All three providers return raw MIME, parsed in-house (`mailparser`). Only INBOX is read, and there is no historical import.
> - Graph: `mailFolders/inbox/messages/delta` (page size 50; `nextLink`/`deltaLink` must be on `graph.microsoft.com` with a `/messages/delta` path; `410` resyncs from now−3d), bodies from `messages/{id}/$value`, and `internetMessageHeaders` for messages over 2 MB.
> - Gmail: `users.history.list` (`messageAdded`, `labelId=INBOX`) from the profile's `historyId`; `404` resyncs with `messages.list?q=in:inbox newer_than:3d` (up to 200); bodies from `messages.get?format=raw`, or `format=metadata` over 2 MB.
> - New `ProviderCaller` operations `mailbox.sync` (the change list) and `mailbox.read` (one message) are metered in `provider_calls`. `ProviderHttp.bytes` returns raw responses under a per-call byte cap. An `AUTH` failure retries once with a refreshed token, then disconnects the mailbox; `429` maps to `PROVIDER_BUSY`.
> - Fakes: new fixtures in `packages/core/fixtures/providers/microsoft_graph/` (`delta.*`, `message-mime.ok.json`) and `google_gmail/` (`history.*`, `inbox-list.one.json`, `message-raw.ok.json`). The SMTP/IMAP fake reads a file-backed inbox (`FileInboxStore`) that the worker CLI `dev:inbound` fills in fake mode.
> - Scopes are unchanged: `Mail.Read` and `gmail.readonly` were already granted in P3.1b.

1. **Ports and adapters.** Domain modules depend on capability interfaces (`PeopleSearchProvider`, `EmailVerifier`, `MailboxProvider`, ...), never on vendor SDKs. Adapters live in `platform/integrations/providers/<vendor>/` (or `modules/<x>/infrastructure/` for module-specific ones).
2. **One wrapper for all outbound provider calls.** It applies:
   - timeout (default 15 s),
   - retries with exponential backoff and jitter on 429/5xx/network errors (honoring `Retry-After`),
   - a **shared rate limiter** in Valkey per `(provider, credential)`, because provider limits are per key, not per process,
   - a circuit breaker per provider (opens after N consecutive failures, half-opens after a cool-down, raises an alert),
   - **cost metering** to `usage_records`, with credits reserved before the call and settled after,
   - **provenance recording** to `data_provenance` for any personal or company data received,
   - structured logging without PII,
   - response normalization into internal DTOs (Zod-validated).
3. **Credentials** live only in `integration_connections` (encrypted) or server env (platform keys). They never appear in job payloads or the browser.
4. **Respect provider terms.** No caching, sharing or resale beyond what the contract allows. Flags per provider (`cacheTtl`, `crossTenantShareAllowed=false`, `storeAllowed`) live in the adapter config.
5. **Fakes for every port.** Each capability has an in-memory fake used in unit and integration tests and in local development (`INTEGRATIONS_MODE=fake`).
6. **Inbound webhooks** use the shared intake (signature check, `webhook_events`, async processing). See SECURITY.md §7.6.

```mermaid
flowchart LR
    subgraph domain["Domain modules"]
        pros["prospecting"]
        enr["enrichment"]
        ver["verification"]
        mbx["mailboxes / email-engine"]
        mtg["meetings"]
        bill["billing"]
        ai["ai"]
    end

    subgraph ports["Capability ports"]
        p1["CompanySearch / PeopleSearch"]
        p2["Enrichment / EmailFinder"]
        p3["EmailVerifier"]
        p4["WebSearch / PageRender"]
        p5["MailboxProvider"]
        p6["CalendarProvider / BookingProvider"]
        p7["LlmProvider"]
        p8["PaymentProvider"]
    end

    subgraph wrapper["Provider call wrapper"]
        w["timeout, retry, rate limit,<br/>circuit breaker, metering,<br/>provenance, normalization"]
    end

    subgraph adapters["Vendor adapters"]
        a1["Apollo, PDL, ..."]
        a2["Hunter, ..."]
        a3["ZeroBounce, NeverBounce, ..."]
        a4["Brave, Tavily, Exa, ..."]
        a5["Gmail API, MS Graph, SMTP/IMAP"]
        a6["Google Cal, MS Cal, Cal.com, Calendly"]
        a7["OpenAI, Anthropic"]
        a8["Stripe"]
    end

    pros --> p1
    enr --> p2
    enr --> p4
    ver --> p3
    mbx --> p5
    mtg --> p6
    ai --> p7
    bill --> p8
    ports --> w --> adapters
```

---

## 2. Integration Catalog

| Category | Purpose | MVP candidate(s) | Alternatives | Phase | Credential model |
|----------|---------|-----------------|--------------|-------|-----------------|
| **LLM** | Extraction, ICP, copy, classification | Anthropic (Claude) **and** OpenAI behind `AiGateway` | Others via new adapter | 0–1 | Platform-managed |
| **Website fetching** | Crawl customer site, company homepages | SafeFetch + `htmlparser2` with in-house boilerplate removal (ADR-0041; cheerio and readability not used) | Hosted renderer (Firecrawl, ScrapingBee) for JS-heavy sites | 1 | n/a / platform |
| **Web search** | News, triggers, lookalike discovery | Brave Search API **or** Tavily | Exa, SerpAPI | 2 | Platform-managed |
| **Company and people data** | Discovery and enrichment | **Hunter.io (Discover + Domain Search), implemented P2.3 (ADR-0047)**; **Apollo.io (company search, people search + bulk match, organization enrich), adapter and fake built, real mode after Apollo's written OK (ADR-0056)** | People Data Labs, Lusha, Snov.io, Crunchbase (firmographics) | 2 | **BYOK first**; our Hunter key as fallback (§8, ADR-0055) |
| **Email finding** | Find business email for a person at a domain | Hunter.io (domain search, email finder); Apollo.io (people match, ADR-0056) | Snov.io, Dropcontact | 2 | BYOK (the workspace's default data key, ADR-0056); our Hunter key as fallback (ADR-0055) |
| **Email verification** | Validate deliverability before sending | **Lowest-cost reliable verifier**: MillionVerifier **or** Bouncer (evaluate accuracy on a labeled sample) | ZeroBounce, NeverBounce, Kickbox | 2 | Platform-managed, 1 credit per email (target cost ≤ $0.004) |
| **Local business discovery** | SMB targets (agencies, clinics, trades) | Google Places API (New): text search | Yelp Fusion | Later | Platform-managed. ToS limits storage |
| **Technographics** | Tech-stack signals | (provider-native fields first) | BuiltWith, Wappalyzer API | Later | BYOK |
| **Mailbox: generic** (launch priority 1) | Any host, **including Gmail and Google Workspace via app passwords**, Zoho, Outlook.com, Fastmail, cPanel/Hostinger mail | SMTP (`nodemailer`) + IMAP (`imapflow`) | n/a | 3 (MVP) | Per-user credentials |
| **Mailbox: Microsoft 365** (launch priority 1) | Send and sync replies | Microsoft Graph Mail (OAuth 2.0) | n/a | 3 (MVP) | Per-user OAuth |
| **Mailbox: Google (OAuth)** (priority 2) | Send and sync replies | Gmail API (OAuth 2.0) in Google **testing mode** for allow-listed beta users | IMAP/SMTP with app password | 3 (limited), V1 GA after verification + CASA | Per-user OAuth |
| **Transactional email** | Invites, resets, alerts (not outreach) | **Amazon SES** (lowest cost) **or Resend** (free tier, simplest setup) | Postmark, Mailgun | 0 | Platform-managed |
| **Calendar** | Free/busy, create events | Google Calendar API, Microsoft Graph Calendar | n/a | 4 | Per-user OAuth |
| **Booking links** | Prospect self-booking | Cal.com (API + webhooks), Calendly (API + webhooks) | Any URL (no sync) | 4 | Per-workspace |
| **Billing** | Subscriptions, credit packs, invoices, tax | Stripe (Checkout, Billing, Customer Portal, Tax, webhooks) **if available in the company's country** | Paddle or Lemon Squeezy as merchant of record (handles global VAT, works from more countries) | 5 (**MVP**) | Platform |
| **CRM** | Push meetings and leads, pull exclusions | HubSpot | Pipedrive, Salesforce | Later | Per-workspace OAuth |
| **Error monitoring** | Errors and performance | Sentry (free/developer tier) | GlitchTip (self-host) | 0 | Platform |
| **Logs, metrics, uptime** | Observability | Better Stack **or** Grafana Cloud (free tiers), UptimeRobot for uptime | Self-host on a bigger box | 0 | Platform |
| **DNS / CDN** | Domains, DNS, optional proxy | Cloudflare (free plan) | Registrar DNS | 0 | Platform |
| **Object storage** | Backups, imports and exports | Cloudflare R2 **or** Backblaze B2 (S3-compatible) | AWS S3, Hostinger object storage | 0 | Platform |

---

## 3. LLM Providers

- **Adapters:** official SDKs (`@anthropic-ai/sdk`, `openai`) wrapped as `LlmProvider`:

```ts
interface LlmProvider {
  readonly key: 'anthropic' | 'openai';
  generate(req: LlmRequest): Promise<LlmResponse>;           // messages, schema (JSON), maxTokens, temperature
  submitBatch?(reqs: LlmRequest[]): Promise<ProviderBatch>;  // async bulk, discounted
  getBatch?(id: string): Promise<ProviderBatchResult>;
  countTokens?(req: LlmRequest): Promise<number>;
}
```

- **Structured output:** use each provider's native JSON-schema or tool-based structured output, then **always** validate with Zod. On validation failure, retry once with a repair prompt containing the error, then fail as `INVALID_OUTPUT`.
- **Prompt caching:** order prompts as stable system prompt → workspace/campaign context → per-item variables, so provider-side caching can apply to the shared prefix.
- **Batch:** draft generation for large enrollments and nightly re-scoring use provider batch APIs where available (results polled by a `maintenance` job).
- **Fallback:** on provider outage or open circuit, route to the fallback provider in the tier config. Record `provider`/`model` per `ai_runs` row.
- **Pricing table:** per-model token prices live in `config/ai-pricing.yaml` (input, cached input, output, batch discount) so costs are computed in-house. Review monthly.
- **Model IDs** are configured per environment (ARCHITECTURE.md §12.2). Never hard-code them in modules.

---

## 4. Prospect Data

### 4.1 Ports

```ts
interface CompanySearchProvider {
  searchCompanies(q: CompanyQuery, ctx: ProviderContext): Promise<Page<CompanyCandidate>>;
  estimate?(q: CompanyQuery, ctx: ProviderContext): Promise<{ total: number; credits: number }>;
}
interface PeopleSearchProvider {
  searchPeople(q: PeopleQuery, ctx: ProviderContext): Promise<Page<PersonCandidate>>; // often without emails
}
interface EnrichmentProvider {
  enrichPerson(input: PersonLookup, ctx: ProviderContext): Promise<EnrichedPerson | null>;
  enrichCompany(input: { domain: string }, ctx: ProviderContext): Promise<EnrichedCompany | null>;
}
interface EmailFinderProvider {
  findEmail(input: { firstName: string; lastName: string; domain: string }, ctx: ProviderContext)
    : Promise<{ email: string; confidence: number } | null>;
}
```

`CompanyQuery` and `PeopleQuery` are **our** normalized vocabulary (industries, employee ranges, countries, titles, seniorities, departments, technologies, keywords). The ICP module stores per-provider mapped filters in `icps.provider_filters`, generated by the Search Planner and editable by the user.

### 4.2 Waterfall

```mermaid
flowchart LR
    s["ICP + personas"] --> cs["Company search<br/>provider A"]
    cs --> ps["People search<br/>filtered by persona"]
    ps --> has{"Email<br/>present?"}
    has -- "yes" --> v["Verify"]
    has -- "no" --> f1["Email finder<br/>provider A"]
    f1 --> f1ok{"Found?"}
    f1ok -- "yes" --> v
    f1ok -- "no" --> f2["Email finder<br/>provider B, optional"]
    f2 --> v
    v --> done["Contact ready for scoring"]
```

- The waterfall order is per-workspace configuration. It stops at the first verified result to save credits.
- **Not built yet (V1, DISC-07).** Today a workspace with several data keys uses its **default** key for discovery, Find email and Enrich company: the one an Owner or Admin marked on Channels, else the first connected (ADR-0056). Keys are never chained.
- Before any paid call: dedupe against existing `contacts` and `companies`, check `suppressions` (email hash and domain), check ICP exclusions and the country policy.
- Credit estimate shown to the user before large runs. A `CONFIRM_SPEND` task is created above the workspace's threshold.

### 4.3 Rules

- Store only the fields we use (DATABASE_DESIGN.md §5.3). Trim raw payloads.
- Record `data_provenance` for every contact and company field set.
- Honor provider-specific storage and refresh terms (for example, max cache TTL or attribution requirements).
- **Excluded sources:** LinkedIn scraping or automation, browser-extension scraping, purchased or rented lists, and any provider unable to state its lawful sourcing.

---

## 5. Email Verification

```ts
interface EmailVerifier {
  verify(email: string, ctx: ProviderContext): Promise<VerificationResult>;
  verifyBatch?(emails: string[], ctx: ProviderContext): Promise<{ batchId: string }>;
  getBatch?(batchId: string, ctx: ProviderContext): Promise<VerificationResult[] | 'PENDING'>;
}
type VerificationResult = {
  email: string;
  result: 'VALID' | 'INVALID' | 'CATCH_ALL' | 'UNKNOWN' | 'DISPOSABLE' | 'ROLE';
  subStatus?: string; // provider detail, e.g. mailbox_not_found, spamtrap, abuse
  raw?: unknown;      // trimmed
};
```

- **Send policy:** `VALID` is sent. `CATCH_ALL` is sent only if the campaign opts in, capped at 10% of daily volume by default. `UNKNOWN` is re-checked once after 24 h. `INVALID`, `DISPOSABLE` and spam-trap or abuse sub-statuses are suppressed. `ROLE` (info@, sales@) is excluded by default.
- Batch endpoints for imports over 100 rows. Single verification for just-in-time checks.
- **We never perform SMTP RCPT probing from our own servers.** It harms IP reputation, outbound port 25 is commonly blocked on VPS hosts, and it gives unreliable results on catch-all domains.

---

## 6. Mailboxes

### 6.1 Port

```ts
interface MailboxProvider {
  readonly kind: 'GOOGLE' | 'MICROSOFT' | 'SMTP_IMAP';
  verifyConnection(ctx: MailboxContext): Promise<ConnectionHealth>;
  send(mime: OutboundMessage, ctx: MailboxContext): Promise<{ providerMessageId: string; providerThreadId?: string }>;
  syncSince(cursor: SyncCursor | null, ctx: MailboxContext): Promise<{ messages: InboundMessage[]; nextCursor: SyncCursor }>;
  findSentByMessageId(rfcMessageId: string, ctx: MailboxContext): Promise<boolean>; // crash reconciliation
  refreshCredentials?(ctx: MailboxContext): Promise<void>;
}
```

MIME is composed in-house (`nodemailer` MailComposer) with a deterministic `Message-ID`, `In-Reply-To`/`References` for follow-ups, `List-Unsubscribe` and `List-Unsubscribe-Post`. It is then submitted raw (Gmail `users.messages.send` with `raw`, Graph `sendMail` or MIME upload, SMTP `DATA`).

*As implemented (P3.4, ADR-0060):* the send side is `MailboxSender` (`mailboxes/sending.ts`: `send`, `findSent`, `appendToSent`, `reliableSentCopies`), reachable only from `email-engine`'s `OutboundSender`. Graph `POST /me/sendMail` with the base64 MIME as `text/plain` (202) and Gmail `users.messages.send {raw, threadId}` are `ProviderCaller` operations with one attempt (`maxAttempts: 1`); the lookups are Graph `sentitems/messages?$filter=internetMessageId eq '…'` and Gmail `messages.list q=rfc822msgid:`. SMTP sends `{envelope, raw}` to the pinned IP, then an IMAP `APPEND` to `\Sent` unless `smtp_saves_sent`; the lookup is an IMAP header search in `\Sent`. Fakes: the HTTP fakes accept sends and find nothing; `FakeMailboxProvider` keeps its Sent store in memory (tests) or in a JSONL file on the private volume (dev), with scripted outcomes.

### 6.2 Google Workspace (Gmail API)

| Item | Detail |
|------|--------|
| Scopes | **Least privilege (owner decision 2026-12-05, ADR-0053):** `gmail.send` (classified *sensitive*) to send and `gmail.readonly` (classified *restricted*) to read replies. No `gmail.modify`, and no `openid email`: the address comes from `users.getProfile` (ADR-0054 §2) |
| As implemented (P3.1b, ADR-0054) | Provider key `google_gmail` (category `MAILBOX`, credential source `oauth`, not in the BYOK catalog). Hosts `oauth2.googleapis.com` and `gmail.googleapis.com`. A separate client from sign-in (`GMAIL_OAUTH_CLIENT_ID/SECRET`), offered to `GMAIL_OAUTH_TEST_USERS` only. Code exchange, refresh, the connection test (`users.getProfile`, `labels/INBOX`) and revoke on disconnect are `ProviderCaller` operations (metering, rate limit, circuit breaker); form values are scrubbed from errors |
| **Verification** | Sensitive scopes need Google OAuth app verification. **Restricted scopes also need an annual third-party security assessment (CASA)**, which has a cost and takes several weeks. Until verified, the app is limited to a small number of test users and shows an "unverified app" warning |
| Sync | Polling `users.history.list` from the stored `historyId` every 2–5 min. Full resync if the history ID expires. Push via `users.watch` + Cloud Pub/Sub later. As built (P3.6, ADR-0063): about every 3 min through `inbox.sync-dispatch`; the first sync takes the profile's current `historyId`; an expired history (`404`) resyncs with `messages.list?q=in:inbox newer_than:3d`; bodies via `messages.get?format=raw` (`format=metadata` over 2 MB); metered as `mailbox.sync` and `mailbox.read` |
| Limits | Per-user sending limits apply (Workspace daily limits). Our caps are far below them. Handle `429` and `403 rateLimitExceeded` by pausing the mailbox |
| Fallback | IMAP/SMTP with an app password where the Workspace admin allows it |

> **Startup approach (AD-20):** at launch the Gmail OAuth app stays in Google **testing mode**, usable only by allow-listed test users (design partners). Everyone else connects Gmail or Google Workspace through **SMTP/IMAP with an app password** (requires 2-Step Verification and an admin policy that allows it), and the UI guides them through it. Complete Google brand verification early (needed for Google sign-in branding). Defer the restricted-scope verification **and the paid CASA assessment** until revenue justifies it (V1 target), then make Gmail OAuth generally available.

### 6.3 Microsoft 365 (Graph)

| Item | Detail |
|------|--------|
| Scopes (delegated) | **Least privilege (owner decision 2026-12-05, ADR-0053):** `Mail.Send`, `Mail.Read`, `User.Read`, `offline_access`. No `Mail.ReadWrite` |
| As implemented (P3.1b, ADR-0054) | Provider key `microsoft_graph` (category `MAILBOX`, credential source `oauth`, not in the BYOK catalog). Hosts `login.microsoftonline.com` and `graph.microsoft.com`. The sign-in Entra app with the mail permissions added (`MS_OAUTH_CLIENT_ID/SECRET`). Code exchange, refresh and the connection test (`/me`, `/me/mailFolders/inbox`) are `ProviderCaller` operations. No per-app revoke for delegated tokens |
| App registration | Multi-tenant Entra ID app. **Publisher verification** recommended, because many tenants restrict user consent to verified publishers or require admin consent |
| Sync | Delta query on Inbox and SentItems (`/messages/delta`) every 2–5 min. Change-notification subscriptions later (need renewal and a public endpoint). As built (P3.6, ADR-0063): Inbox only (`mailFolders/inbox/messages/delta`, page size 50), about every 3 min through `inbox.sync-dispatch`; the first cursor `{since}` is a delta query filtered on `receivedDateTime ge since`, then `{nextLink}`/`{deltaLink}`; bodies via `messages/{id}/$value`, `internetMessageHeaders` over 2 MB; metered as `mailbox.sync` and `mailbox.read`. SentItems is used only for the stuck-send lookup |
| Note | Exchange Online is retiring Basic-auth SMTP AUTH. Use Graph with OAuth for M365, not SMTP passwords |

### 6.4 Generic SMTP/IMAP

- SMTP submission over 465 (implicit TLS) or 587 (STARTTLS). TLS is required and certificates are validated.
- IMAP polling with `UIDVALIDITY` + last UID cursor on INBOX (and Sent for reconciliation). No long-lived IDLE connections on KVM 2.
  *As built (P3.6, ADR-0063):* `SmtpImapProvider.fetchInbox` takes a read-only INBOX lock; the first sync starts at the current `UIDNEXT` (no historical import), then `UID SEARCH uid n:*`; a changed `UIDVALIDITY` searches `SINCE now−3d`. Messages over 2 MB are read as their first bytes (headers only).
- Other port numbers are accepted, but TLS or STARTTLS is always required (certificate verified, TLS 1.2 or later, no plaintext fallback).
- The connection test on save covers SMTP auth and IMAP login (INBOX UIDVALIDITY/UIDNEXT and the `\Sent` folder), in parallel under one 15 s deadline. The test send to self is P3.4.
- **Presets** (PRD MBX-02, `MAILBOX_PRESETS` in `@lga/contracts`): Gmail/Google Workspace (`smtp.gmail.com:465`, `imap.gmail.com:993`, app password required), Outlook.com (with a notice that Microsoft is retiring passwords; use Microsoft sign-in), Zoho, Hostinger mail, Fastmail, generic. Errors are mapped to specific codes on the field to fix: `AUTH_FAILED`, `APP_PASSWORD_REQUIRED`, `TLS_ERROR`, `HOST_UNREACHABLE`, `HOST_NOT_ALLOWED`, `TIMEOUT`.
- Mailbox servers are the customer's own servers, not providers: calls go through the mail host policy (public IPs only, ADR-0022) instead of `ProviderCaller`, and have their own rate limits (ADR-0053 §3). The password is sealed in `provider_connections` (`category = MAILBOX`, provider `smtp_imap`) and never shown again, not even its last characters.
- Tests: an in-process `smtp-server` and a pinned GreenMail container (`greenmail/standalone:2.1.16`) in dev and CI. Fake mode uses `FakeMailboxProvider` (password prefixes choose the outcome).

### 6.5 DNS health checks (no third party)

Node `dns/promises` lookups for SPF (`TXT v=spf1`, include the provider), DMARC (`_dmarc` TXT, policy), DKIM (`<selector>._domainkey`, known selectors: Google `google`, Microsoft `selector1`/`selector2`, plus user-supplied ones) and MX. Results are stored on `sending_domains` with fix-it instructions per DNS host in the UI (`dns-guidance.ts` in contracts). Consumer domains (gmail.com, outlook.com, …) are shown as managed by the provider and count as passing (ADR-0053 §6).

---

## 7. Calendars, Booking and Meetings

```ts
interface CalendarProvider {
  getFreeBusy(range: { from: Date; to: Date }, ctx: CalendarContext): Promise<BusyInterval[]>;
  createEvent(evt: NewEvent, ctx: CalendarContext): Promise<{ externalEventId: string; meetingUrl?: string }>;
}
interface BookingProvider {
  verifyWebhook(rawBody: Buffer, headers: Headers): boolean;
  parseWebhook(payload: unknown): BookingEvent; // created, rescheduled, canceled
}
```

- **MVP (Phase 4):** booking-link mode. The workspace and each user set a booking link (Cal.com, Calendly or any URL), and the reply assistant drafts a response with the link. Meetings are logged manually from the thread, the contact or the Meetings page (PRD MTG-01, MTG-02; built in P4.3, ADR-0067). No calendar or booking API integration is needed for launch.
- **V1:** booking webhooks (Cal.com, Calendly) create or update `meetings` automatically and stop the enrollment. Attendees are matched by email to contacts (PRD MTG-03).
- **V1:** slot proposals. Read free/busy from the user's connected Google or Microsoft calendar and propose 2–3 slots in the prospect's timezone. On confirmation the user (not AI) sends the invite via `createEvent`.

---

## 8. Credential Model: Platform-managed vs BYOK

| Model | What it means | Pros | Cons |
|-------|--------------|------|------|
| **BYOK** | Customer connects their own provider account and API key | Customer is the provider's licensee (clean licensing). No data-resale agreements needed. Our cost risk is zero | More setup friction. Feature depth varies by customer plan |
| **Platform-managed** | We hold the provider contract and resell usage as credits | Smooth onboarding. Single bill | Many data providers prohibit resale without a partner or reseller agreement. Cost and fraud risk. Margin management |

**Decision (PRD D2/D3):**
- **Data providers (discovery, enrichment, email finding): BYOK + CSV import at launch.** They cost **0 platform credits**, because the customer's provider bills them directly. Platform-managed data comes later, only with explicit reseller or partner agreements.
- **Amended 2026-12-06 (owner decision, [ADR-0055](architecture/adr/ADR-0055-platform-data-key.md)):** BYOK is optional. Without a key of its own, a workspace uses our Hunter key, paid in credits: 1 per new contact found by discovery, 1 per email found, 1 per company whose details get filled in. A workspace key in error is reported, never replaced by ours. Real mode waits on the owner confirming Hunter's terms for this use (LONG_LEAD_TASKS item 13).
- **Email verification, web search/research, LLMs: platform-managed**, paid with credits (PRD §8.4) and recorded in `usage_records`. Reply classification is free.

---

## 9. Billing (Stripe, or a merchant of record) [MVP]

Plans, limits and credit costs are defined in PRD §8 and mirrored in `platform/billing/plans.ts`.

| Flow | Implementation |
|------|---------------|
| Trial | No payment provider involved. `workspaces.trial_ends_at` + a `TRIAL` credit grant of 150 credits |
| Subscribe | Hosted Checkout (`mode=subscription`) with monthly and annual prices per plan, plus quantity-based add-ons for extra seats and mailboxes |
| Manage | Customer Portal for payment method, invoices and cancellation. Plans and add-ons change on our Billing page, because the portal cannot change a subscription with several products (ADR-0069). Upgrades are prorated immediately. Downgrades take effect at period end (PRD BIL-02) |
| Plan credits | On `invoice.paid` for a subscription period, create a `PLAN` credit grant (`external_ref` = invoice id) expiring at period end |
| Credit packs | Hosted Checkout (`mode=payment`) for 1k/5k/20k/100k packs. On `checkout.session.completed` (paid), create a `PACK` grant valid for 12 months (`external_ref` = session id) |
| Failed payment | On `invoice.payment_failed`, set `PAST_DUE` with a 7-day grace period (`grace_period_ends_at`), then campaigns pause with `PAST_DUE`. Data is kept (PRD BIL-05) |
| Cancellation | `customer.subscription.deleted` at period end → workspace `READ_ONLY` for 30 days (PRD BIL-06) |
| Tax | Stripe Tax for VAT/GST/sales tax where registered. A merchant of record handles this automatically |
| Overage | **None in MVP.** Limits stop usage and prompt an upgrade or pack purchase. No surprise bills |

**As built (P5.2, ADR-0069):** the `stripe` platform provider (HTTP API, pinned version, no SDK), prices from `pnpm billing:prices`, a file-backed fake with its own payment pages, `dev:billing` in the worker CLI, and `pnpm billing:sandbox`. Live keys are refused until that run passes ([OPS_SETUP.md](OPS_SETUP.md) step 11).

All webhooks are signature-verified and idempotent (SECURITY.md §7.6–7.7). If Stripe is not available in the company's country, the same flows map onto Paddle or Lemon Squeezy (checkout, subscriptions, one-time products, webhooks) behind the `PaymentProvider` port.

---

## 10. Provider Evaluation Checklist

Complete one entry per provider before building its adapter:

| Criterion | Notes |
|-----------|-------|
| API capability fit | Endpoints, filters, field coverage for target markets |
| Data sourcing and lawful basis | How the provider collects data. GDPR/CCPA posture. DPA available |
| ToS: storage, caching, display, resale, AI use | Allowed retention, cross-customer sharing, whether data may be sent to LLMs |
| Pricing and credit model | Per call or record, minimums, overage |
| Rate limits | Per key, per minute or day, concurrency |
| Reliability | Status page, SLA |
| Webhooks and batch | For async workloads |
| Sandbox or test keys | For CI and staging |
| Security | SOC 2 / ISO 27001, key scoping, IP allowlisting |
| Decision | Adopt / Reject / Later, with date and owner |

### Decision register

| Provider | Category | Status | Date | Notes |
|----------|----------|--------|------|-------|
| Hunter.io | Email finding / company data (BYOK) | **Adopt** (catalog and fake in P2.1; real adapter in P2.3) | 2026-12-01 | Gate 1 choice: ToS §4 allows API use through a third-party product. Storage/cache limits and the live request shape (`GET /v2/account`, `X-API-KEY`) are confirmed with the P2.3 adapter (ADR-0044). **Live check passed 2026-12-07; real adapter on for customers' own keys.** Our own key for customers (ADR-0055) stays off in real mode until Hunter confirms the terms (`platformFallbackApproved`, LONG_LEAD_TASKS item 13) |
| Apollo.io | Company and people data, email finding (BYOK only, never our fallback) | **Build; real mode after Apollo's written OK** (owner, 2026-12-07) | 2026-12-07 | Adapter, fake and `provider:check apollo` built (ADR-0056). ToS §3(g)(i)(1) ("may not provide access to any API to a third party") needs Apollo's written answer for use inside our product, and which plans include the API (LONG_LEAD_TASKS item 14). Each revealed email costs the customer an Apollo credit; the estimate shows Apollo credits |
| MillionVerifier (Bouncer fallback) | Email verification (platform-managed) | **Adopt** (owner, 2026-12-04; adapter and fake in P2.6, live check pending) | 2026-12-04 | Single checks per address (ADR-0050). Mapping: ok → VALID, catch_all → CATCH_ALL, invalid → INVALID, disposable → DISPOSABLE, unknown → UNKNOWN, role flag on ok/catch_all → ROLE; `error` is a provider failure |

---

## 11. Long-lead Items (start early)

| Item | Why | Start by |
|------|-----|----------|
| Google brand verification (sign-in consent screen) + Gmail OAuth app in testing mode | Google sign-in branding. Gmail OAuth for allow-listed design partners | Phase 1 |
| Gmail restricted-scope verification + CASA assessment | Gmail OAuth for everyone. **Deferred until revenue justifies it** (AD-20) | V1 |
| Microsoft Entra app + publisher verification | Avoids consent blocks in M365 tenants. Free, but takes days | Phase 1 |
| Data-provider accounts and API access (first BYOK adapter) | Some APIs require paid plans or sales contact | Phase 1 |
| Transactional email domain setup (SPF/DKIM/DMARC for the platform domain, SES production access request) | Invites and resets must deliver | Phase 0 |
| Stripe account + Stripe Tax (or merchant-of-record application) | **Billing ships in MVP** (Phase 5). Merchant-of-record approval can take 1–2 weeks | Phase 2 |
| Legal docs (ToS incl. subscription and credit terms, AUP, Privacy, DPA, sub-processors) | Needed for OAuth branding, billing and launch | Phase 1–2 |
