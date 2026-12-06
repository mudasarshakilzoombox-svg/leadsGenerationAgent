# ADR-0047: Discovery implementation: search planner and the Hunter adapter (P2.3)

- **Status:** Accepted · **Date:** 2026-12-02 · **Implements:** PRD DISC-02, DISC-03,
  ADR-0011 (BYOK and provenance), ADR-0013 (suppression before paying), 05-ai-orchestration
  SEARCH_PLANNER (deterministic part), 06-background-jobs `discovery` queue
- **Amended by [ADR-0055](ADR-0055-platform-data-key.md) (2026-12-06):** without a key of the workspace's own, these calls use our Hunter key and are charged in credits per result found.
- **Owner decisions (2026-12-02):**
  1. the AI refinement step (`search.plan`) is deferred;
  2. Hunter goes live only after the owner runs a live check;
  3. companies already in the workspace are searched again.

## Context
P2.1 built the provider framework with Hunter as the only catalog entry, fake-only, with just a key
test. P2.2 built the credit ledger. Discovery needs:
- a search plan from an ACTIVE ICP;
- an estimate before running;
- confirmation above 500 contacts;
- a background run with live counters and cancel;
- dedupe, suppression and exclusion checks before paid calls;
- provenance for every stored field.

## Decision
1. **Search plan in our vocabulary.**
   - `planFromIcp` (prospecting `domain/`, pure) copies the ICP firmographics and exclusions and
     unions the chosen personas' seniorities, departments and title keywords.
   - Defaults: `maxCompanies` 50 (max 100), `contactsPerCompany` 5 (max 10).
   - The plan is stored on the run (`discovery_runs.query_plan`) and edited there.
     `icps.provider_filters` stays unused: the ICP module owns ICPs, and plans are per run.
   - The user edits the plan in the same vocabulary as the ICP editor.
   - The AI `search.plan` task is deferred. The deterministic mapping covers every structured
     field; add it later if plans prove weak.
2. **Capability ports** on `ProviderAdapter`: `companySearch`, `peopleAtDomain`, `searchQuota`.
   - Inputs and outputs use our taxonomy. Each adapter maps to its provider's terms and trims
     answers to stored fields.
   - The optional `classifyFailure(status, body, retryAfter)` fixes providers whose statuses
     differ from the generic mapping.
   - Two new failure kinds, both non-retryable and not counted by the breaker:
     - `QUOTA_EXHAUSTED`: the customer's plan is out of searches;
     - `PLAN_LIMITED`: the plan lacks the call.
   - A per-operation `rpm` on `ProviderOperation` adds a tighter limiter bucket (Hunter Discover:
     50/min).
3. **Hunter** (public API v2 docs, read 2026-12-02):
   - Calls:
     - `POST /v2/discover` (free) finds companies: HQ country include/exclude, industries mapped
       to Hunter's names, headcount (same buckets as ours), keywords (`match: any`), up to 100
       excluded domains, ≤ 100 results;
     - `GET /v2/domain-search` (1 Hunter search) finds named people at one domain: `type=personal`
       plus seniority and department;
     - `GET /v2/account` (free) returns the searches left.
   - **Not filtered by Hunter:** revenue (no filter) and technologies (paid-only, ignored on
     free plans). They are reported as notes on the estimate.
   - **Error mapping:**
     - 403 is the rate limit, except `no_discover_access` → `PLAN_LIMITED`;
     - 429 with Retry-After → `RATE_LIMITED`; 429 without → `QUOTA_EXHAUSTED`;
     - 400 `pagination_error` → `PLAN_LIMITED`.
   - **One run searches at most 100 companies**: free Hunter plans cannot page Discover. Paging
     for paid plans is a follow-up.
   - **Live gate:** `pnpm provider:check hunter` runs Account, two Discover calls covering every
     mapped industry, and one Domain Search. It uses `HUNTER_CHECK_KEY` from the shell, never
     `.env`, and prints counts only. `--record` writes redacted answers to `fixtures/providers/
     hunter/recorded/`. `realAdapter` stays `false` until the owner runs it and flips the flag.
4. **Estimate** (pure `buildEstimate`, AIC-ACT-PLAN: never a model).
   - Companies matching: Discover's `meta.results`.
   - Companies to search: capped by `maxCompanies`.
   - Contacts (upper bound): per company, min(named addresses, `contactsPerCompany`).
   - Verification credits shown for later (1 per contact, ENR-02).
   - Hunter searches (at most one per company with people) and the searches left.
   - `requiresConfirmation` when contacts > 500 (`DISCOVERY_CONFIRM_THRESHOLD`). A workspace
     setting for the threshold comes later.
   - A failed estimate leaves the run PLANNED with `{code, message}`.
5. **Run lifecycle:** `PLANNED → AWAITING_CONFIRMATION → QUEUED → RUNNING → COMPLETED | FAILED |
   CANCELED`.
   - **Start** requires an estimate, confirmation when required (428 `PRECONDITION_REQUIRED`,
     reason `CONFIRMATION_REQUIRED`) and room under the stored-contact limit (402
     `QUOTA_EXCEEDED`). It is serialised per ICP (advisory lock plus a partial unique index on
     active runs), audited, then the job is enqueued after commit.
   - **Cancel** stops a queued run at once. A running run gets `cancel_requested_at` and stops
     after the current company; partial results are kept (DISC-03 AC5).
   - Discovery spends **0 platform credits** (PRD §8.4).
6. **Runner** (worker, queue `discovery`, concurrency 2, one run per workspace through the fairness
   lease, `provider` retry policy):
   - The candidate list is fixed on the first attempt (`candidates`), so a redelivered job resumes
     from `companies_processed` on the same list.
   - **Before any paid call**, a company is skipped when it is webmail (static list), an ICP
     exclusion domain, a company marked EXCLUDED or DO_NOT_CONTACT, or a suppressed domain
     (parent domains included).
   - After the domain search, suppressed addresses are skipped, matched by `email_hash` =
     HMAC-SHA256(normalised email, `EMAIL_HASH_PEPPER`).
   - Existing contacts match by email, else by name at the same company (index
     `contacts_name_company_idx`). They count as duplicates and only get a lead for this ICP.
   - New people become, in one transaction:
     - a company: upsert by domain, `ON CONFLICT DO NOTHING`;
     - a contact: `source DISCOVERY`, `lawful_basis LEGITIMATE_INTEREST`, `UNVERIFIED`;
     - a lead: with the matched persona as its segment and `discovery_run_id`;
     - `field_provenance` for every field set (company fields point at the Discover data source;
       contact fields point at that domain search's data source).
   - Generic inboxes are never imported.
   - **Stops:**
     - rate limit → the job is delayed without using an attempt;
     - `AUTH`, `NOT_CONNECTED`, `QUOTA_EXHAUSTED`, `PLAN_LIMITED` → FAILED with partial results;
     - outages are retried, and the last attempt fails the run (`PROVIDER_UNAVAILABLE`);
     - reaching the contact limit → COMPLETED with `CONTACT_LIMIT`.
   - Emits `discovery_run.finished` for notifications (NOT-01, Phase 4).
7. **Counters live on the run row** (`results_found/new/duplicate/suppressed/excluded`,
   `companies_total/processed`). This deviates from 06 §5 ("counted from entity statuses"),
   because skipped candidates never become rows.
   - "Skipped" counts companies skipped before the paid call plus addresses skipped after it.
8. **Compliance read side:** a new `compliance` module (owner of `suppressions`) with
   `SuppressionChecker` and pure hashing and domain matching. The CMP-01 UI and writes, and the
   CMP-02 country policy, come later in Phase 2. Until then, blocked countries are not checked at
   admission; country rules apply at send time (ADR-0042). `EMAIL_HASH_PEPPER` moves to the shared
   backend env, because the worker now hashes too.
9. **Reconciler `discovery-run-stuck`:** QUEUED for more than 5 minutes with no live job, or
   RUNNING with no progress for 15 minutes, is re-enqueued with a new job id. After 3 recoveries
   the run becomes FAILED `STUCK`.
10. **API:** `POST/GET /discovery-runs`, `GET/PATCH /discovery-runs/:id`,
    `POST /discovery-runs/:id/start` (202, Idempotency-Key, verified email) and
    `POST /discovery-runs/:id/cancel` (202).
    - Writes need `prospects.discover` (Owner, Admin, Member); reads need membership.
    - `GET /leads` accepts `discoveryRunId` ("View leads").

## Alternatives considered
- **Store the plan in `icps.provider_filters`:** couples a per-run choice to the ICP and needs
  the ICP module to write it.
- **AI planner now:** adds cost and an eval set for little gain over the structured mapping.
- **Skip known companies:** saves Hunter searches, but a second persona finds nobody there.
  Rejected by the owner.
- **Count progress from entity rows:** cannot count skipped candidates.

## Consequences
- Discovery works end to end in fake mode. Real mode waits for the live check.
- Contacts are capped at 100 companies × 10 people per run.
- The seed's suppression hashes use a seed-only scheme, so seeded address suppressions do not
  match the HMAC check. Seeded domain suppressions do.

## Verification
- **Unit:** planner, mapping (every industry maps), estimate and threshold, state machine,
  suppression hashing, adapter calls and error mapping against fixtures, web screens.
- **Integration (core, real Postgres and Valkey):** full run with exclusions and suppressions
  skipped before paying (zero domain searches for them), dedupe, a second run, 100% provenance,
  cancel, quota, contact limit, rate-limit deferral, resume and the reconciler.
- **Integration (API):** role matrix, confirmation, 402, cross-tenant 404 on every route.
- **Integration (worker):** a run through the queue.
- **E2E:** the discovery flow against the fake Hunter.
