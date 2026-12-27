# ADR-0050: Enrichment and email verification (P2.6)

- **Status:** Accepted · **Date:** 2026-12-04
- **Implements:** PRD ENR-01 (find email), ENR-02 (verification), ENR-03 (company enrichment), ENR-04 basic
  (homepage facts). Amends INTEGRATIONS §5, 06-background-jobs (verification flow), 10-billing §5.1 (freshness
  rule) and DATABASE_DESIGN (new columns).
- **Amended by [ADR-0055](ADR-0055-platform-data-key.md) (2026-12-06):** without a key of the workspace's own, these calls use our Hunter key and are charged in credits per result found.
- **Owner decisions (2026-12-04):**
  1. The platform verifier is **MillionVerifier**. Bouncer stays the documented fallback.
  2. **INVALID and DISPOSABLE: status now, suppression list later.** P2.6 stores the status. Enrollment and
     SendPolicy (SP-06) already refuse anything that is not VALID or CATCH_ALL. CMP-01 (later in Phase 2)
     adds those addresses to the suppression list.
  3. **Homepage facts are a manual action for now** (one company or in bulk, 2 credits, 90-day cache). P2.8
     runs them automatically when a lead reaches tier A or B.
  4. **Single checks in rate-limited batch jobs.** The bulk-file upload and polling flow is deferred until
     volume needs it.

## Context
Discovery (ADR-0047), import (ADR-0048) and records (ADR-0049) fill workspaces with contacts that are all
`UNVERIFIED`. Some have no email, and company firmographics are sparse. Campaigns (Phase 3) need verified
addresses, and personalisation needs short, sourced facts. The PRD requires exact credit accounting:
1 credit per verification, never charged twice for the same address within 60 days (ENR-02 AC5, §8.4), and
2 credits per homepage research, cached 90 days.

## Decision

### 1. Modules and ownership
- **`verification`** (new) owns `email_verifications` and the contact's verification state: the request
  service, the `verify.batch` runner, the pure rules in `domain/` and three reconcilers.
- **`enrichment`** (new) owns `research_facts` and contact and company enrichment: the request service
  (API only, it answers with the dashboard read model), the runner for `enrich.contact`, `enrich.company`
  and `research.company`, the `research.extract` action gate, and two reconcilers.
- Both modules write `contacts` and `companies` directly. `MODEL_OWNERS` already lists them as co-owners
  (DATABASE_DESIGN §3), so the planned `ContactEnrichmentWriter` in prospecting was not needed. Field
  provenance goes through the shared `replaceFieldProvenance` helper exported by prospecting (factored out
  of the P2.5 records service).
- **No cycles.** Auto-verify reacts to domain events (`discovery.finished`, `import.finished` and the new
  `contact.email_set`, emitted by manual add, email edits and the email finder). prospecting never imports
  verification.
- enrichment reads the home page through a new public `WebsiteCrawler.readHomepage` of business-profile
  (robots.txt respected, SafeFetch, the same cleaner as the Website Analyst; the fixture sites in fake mode).

### 2. Schema (expand-only migration `20261206100000_enrichment_verification`)
- **`email_verifications`**: `email_normalized`, `contact_id?`, `provider`, `result`
  (`EmailVerificationResult`: VALID, INVALID, CATCH_ALL, UNKNOWN, DISPOSABLE, ROLE), `sub_status`, `raw`
  (the provider's result flags only), `checked_at`, `expires_at`, `cost_micros`. Composite FK to contacts
  with cascade. Index `(workspace_id, email_normalized, checked_at DESC)`. Kept 12 months.
- **`research_facts`**: `company_id`, `type` (`ResearchFactType`), `statement` (CHECK 1–280 characters),
  `source_url` (NOT NULL, CHECK `^https?://`), `source_title?`, `retrieved_at`, `expires_at` (+90 days),
  `confidence numeric(3,2)?`, `ai_run_id?`, `created_by_user_id?` (set for facts added by hand). Company-level
  facts only (AIC-ACT-RES), so no `contact_id`.
- **contacts:** `email_confidence smallint?` (the finder's 0–100 score, CHECK 0–100), and the pending markers
  `verification_requested_at?` and `email_search_requested_at?`.
- **companies:** the pending markers `enrichment_requested_at?` and `research_requested_at?`, plus
  `research_outcome` (`ResearchOutcome`: FOUND, NONE, UNREACHABLE, BLOCKED) and `researched_at?`.
- Partial indexes on the four markers (`WHERE … IS NOT NULL`).
- **Workspace settings:** `autoVerify` (default true) in the `settings` JSON, changed through the existing
  WS-06 PATCH and `workspace.settings` permission.

**Pending markers instead of run tables.** Every async workflow has a DB status (AGENTS rule 5). A request
sets the marker; the worker clears it last for each record. The markers drive the "Verifying…" and
"Finding facts…" states and the stale reconciler. A run table per request would add rows without adding
information.

### 3. Providers
- **MillionVerifier** (`api.millionverifier.com`, platform credential, `realAdapter: false` until the owner
  runs `pnpm provider:check millionverifier`):
  - `GET /api/v3/?email=&timeout=10` per address; `GET /api/v3/credits` to test the key.
  - The key is a query parameter. `ProviderHttp` gains `authQuery`; the URL, error causes and logs are
    redacted (`redactedCause`).
  - Mapping (pure, tested): disposable → DISPOSABLE, invalid → INVALID, ok or catch_all with the role flag
    → ROLE, ok → VALID, catch_all → CATCH_ALL, unknown → UNKNOWN. `error` and account errors (a rejected
    key, no credits) are provider failures, never results. `subresult` is kept in `sub_status`.
- **Platform credentials in `ProviderCaller`.** A platform provider needs no connection: the key comes from
  `PLATFORM_CREDENTIALS` (`VERIFIER_API_KEY` in real mode, a fake key in fake mode). A missing key is
  NOT_CONNECTED. The calling workspace is still recorded in `provider_calls`; the rate limiter uses one
  platform-wide bucket.
- **Hunter** (the workspace's own key, 0 credits) gains `emailFinder` (`GET /v2/email-finder`) and
  `companyEnrichment` (`GET /v2/companies/find`; 404 means unknown, not a failure).
- Every new call has a fixture-backed fake. The fake verifier picks its answer from the address (test
  prefixes, role local parts, `*disposable.example`) and spreads other addresses about 76/10/8/6 over
  VALID, CATCH_ALL, INVALID and UNKNOWN, so dev data shows every badge.

**Single checks, not bulk files (decision 4).** This deviates from INTEGRATIONS §5 and the
`verify.batch-poll` job in 06-background-jobs. One HTTP call per address inside a batch job of 100 is
simpler, needs no file storage or polling state, and is fast enough at current volumes. Revisit when a
workspace verifies more than about 10,000 addresses a day.

### 4. Verification and exactly-once charging (ENR-02)
- **Request** (`POST /verifications`, ≤ 500 ids): skips deleted, excluded, address-less, already-pending and
  suppressed contacts; answers contacts with a chargeable check from the last 60 days as `alreadyFresh`
  (no job, no charge); refuses with 402 when no credit is available; marks the rest and enqueues one
  `verify.batch` for the workspace.
- **Per contact in the job:**
  1. A check of the same address in this workspace that has not expired is copied to the contact. No call,
     no charge. Checks are never shared across workspaces.
  2. Otherwise reserve 1 credit under `ver:{contactId}:{yyyymmdd}` (10-billing §5.1), call the verifier,
     store the check and the contact status in one transaction (only if the address is unchanged), then
     settle.
  3. **UNKNOWN is stored and shown but released** (not charged), and it expires at once, so a later retry
     costs one credit once.
  4. A failed call releases its reservation. A platform failure (rejected key, empty verifier account)
     stops the batch and clears the markers; an outage or rate limit is rethrown so the job retries with
     backoff; a bad answer for one address skips that address.
  5. An empty balance stops the batch; the remaining contacts stay UNVERIFIED and their markers are cleared.
- **Why this is exactly once.** The fairness lease runs one `verify.batch` per workspace at a time, so the
  same address is never checked twice at once. The freshness lookup on `email_verifications` covers
  duplicates and re-requests within 60 days, which idempotency keys alone cannot (they are per day).
  Reservation keys make replays of the same day safe. Day 61 is a new check and a new charge (tested).
- **Auto-verify (AC1, default on):** after discovery, import and new emails, `autoSweep` marks unverified
  active contacts with an address, up to what the balance pays for (minus contacts already pending), at
  most 2,000 per sweep. The `verification-auto` reconciler is the backstop (contacts older than 30
  minutes). Both do nothing when the workspace turned the setting off.
- **Phase 3 hook (AC4):** `VerificationService.ensureFresh(ws, contactIds, maxAgeDays = 60)` queues contacts
  whose last check is missing, UNKNOWN or older than the window. Enrollment calls it before the first send.

### 5. Find email and company enrichment (ENR-01, ENR-03)
- Both need the workspace's Hunter connection (422 `NO_DATA_PROVIDER` or `DATA_PROVIDER_ERROR`, the same
  as discovery, rather than the 409 in the plan) and cost 0 credits.
- **Find email:** contacts with a first and last name, a company domain and no address. A found address is
  stored only if it is a business address, not suppressed and not another contact's; it gets
  `email_confidence`, `email` provenance (ENRICHMENT, hunter) and status UNVERIFIED, then
  `contact.email_set` triggers auto-verify. Nothing found sets NOT_FOUND ("No email found").
- **Company enrichment** fills only empty firmographic fields (industry, size, headquarters, description,
  founded year, technologies), with ENRICHMENT provenance per filled field, and sets `enriched_at`. Values
  entered by hand or by an earlier source are never overwritten.

### 6. Homepage facts (ENR-04 basic)
- **Request** (`POST /companies/research`, `/companies/:id/research`): companies with unexpired facts, or
  researched within 90 days with nothing found, are answered from the cache (`alreadyFresh`, no charge).
  This also covers the gap of the monthly key `research:{companyId}:{yyyymm}`. 402 when no credit is
  available.
- **Job** (`research.company`, 10 companies per run): reserve 2 credits; read the home page; run
  `research.extract` through `AiActionPipeline`; store at most 3 facts expiring in 90 days. **Settled only
  when at least one fact is stored**; released when nothing is found, the site cannot be read, or the output
  is blocked. The outcome (FOUND, NONE, UNREACHABLE, BLOCKED) is shown on the company. A transient AI
  failure retries the job; on the last attempt the outcome is recorded instead.
- **AI task `research.extract`** (fast tier, 12k in / 800 out, temperature 0.1, `billedByCaller`,
  `untrustedInput`): the context is the company name, domain and the fetched page only. Deterministic checks:
  - AIC-OUT-14: a fact's `sourceUrl` must equal, after normalising, a URL fetched in this run;
  - AIC-OUT-13: statements about a person's private life are dropped;
  - AIC-OUT-15: statements must be grounded in the page (token overlap ≥ 0.6);
  - at most 3 facts, 280 characters each.
  The action gate (AIC-ACT-RES) stores only facts that pass, and nothing when injection is suspected. The
  golden set (`test/ai-evals/research.extract/cases.jsonl`, 22 cases from the fixture sites, 2 of them
  adversarial) is generated by `pnpm --filter @lga/core ai:eval:cases`.
- **Facts by hand (AC3):** add (type, statement, an http(s) source link, `contacts.edit`) and remove. Both
  are audited (`research_fact.added`, `research_fact.removed`). Every stored fact has a source.

### 7. API, jobs, permissions
| Route | Permission | Notes |
|---|---|---|
| `POST /verifications` `{contactIds}` | `contacts.verify` + verified email | 202 `{queued, alreadyFresh, skipped[]}` |
| `POST /contacts/enrich`, `/contacts/:id/enrich` | `contacts.enrich` | find email |
| `POST /companies/enrich`, `/companies/:id/enrich` | `contacts.enrich` | company details |
| `POST /companies/research`, `/companies/:id/research` | `contacts.enrich` + verified email | 2 credits |
| `GET /companies/:id/facts` | member | polled while pending |
| `POST /companies/:id/facts`, `DELETE /companies/:id/facts/:factId` | `contacts.edit` | audited |

- Every request takes an Idempotency-Key and counts against 30 requests per minute per workspace
  (03-api §8). Single-record routes answer 404 for an id the workspace does not have.
- Queues: `verification` (`verify.batch`) and `enrichment` (`enrich.contact`, `enrich.company`,
  `research.company`), concurrency 2 each, 6 attempts with exponential backoff from 60 s. One job per
  workspace per queue (per kind on `enrichment`) at a time. A run handles one batch and enqueues the next
  while records are pending. Job ids carry a random UUID per request.
- Reconcilers: `verification-auto`, `verification-requests-stale` and `enrichment-requests-stale`
  (re-enqueue after 30 minutes, give up after 6 hours), `email-verifications-retention` (12 months),
  `research-facts-expired` (at `expires_at`).
- Audit events: `contacts.verification_requested`, `contacts.email_search_requested`,
  `companies.enrichment_requested`, `companies.research_requested`, `research_fact.added`,
  `research_fact.removed`.

## Consequences
- Leads can be verified and enriched with exact credit accounting and visible sources. The UI shows plain
  status badges with hints, "Verifying…" while pending, the facts card with source links, and an
  "automatic verification" switch in workspace settings.
- The platform pays MillionVerifier per check. UNKNOWN and failed checks are not charged to customers but
  may cost the platform; this is accepted at current volumes.
- Re-verification before first send (ENR-02 AC4), ROLE exclusion at enrollment and suppression-list writes
  (CMP-01) are later work. The services they need exist.
- The real MillionVerifier adapter stays disabled until the owner has checked it against the live API.
