# Gate 2 review: data and compliance

- **Reviewed:** 2026-12-05, on branch `review/gate-2`. It is stacked on `feat/lead-scoring` (2f0fb19). P2.1 to P2.8 are pushed and **none are merged yet**, so this review covers the Phase 2 code as it sits at the end of that stack. Merging must not change the code reviewed here.
- **Criteria:** ROADMAP Gate 2: "Data sourcing, provenance, suppression and credit ledger are correct and lawful before any sending code exists." The Phase 2 exit criteria are below. The prompt pack also asks for a review of lawful-basis capture, retention and DSAR readiness against `docs/SECURITY.md`.
- **Verdict:** **Not yet signed off; only the owner's real run is left.**
  - Criteria 2, 3 and 4 are **met**. Criterion 2 met after the follow-up `fix/gate2-suppression-gaps` (2026-12-05) closed the four gaps F1 to F4 the first pass found (§6.2).
  - Criterion 1 is **met in the fake-provider rehearsal**. It still needs the owner's design-partner run with real providers (§5).
  - The compliance review (§7) found that DSAR/erasure (PRD CMP-04, MVP) was in no ROADMAP phase, and the Phase 3 schema would block the documented erasure procedure. **Owner decision 2026-12-05:** both go into Phase 3, before P3.4 (sending) (§8, §9).

## 1. Exit criteria

| # | Criterion | Result | Evidence |
|---|---|---|---|
| 1 | From an active ICP, at least 200 verified, scored leads for a design partner | **Rehearsal PASS (257). Owner run pending** | §2 rehearsal on real Postgres and Valkey with the fake Hunter and fake MillionVerifier. The real run is §5 |
| 2 | Suppressed or excluded contacts are never admitted or charged | **PASS** | §2 planted records, §6 path matrix, metrics query 2a–2d (§5). The gaps F1–F4 found on later paths are fixed (§6.2) |
| 3 | Provenance is recorded for 100% of contacts | **PASS** | §4: rehearsal 0 missing out of 335 contacts; dev DB 0 missing on every app-created contact (6 seed or fixture rows lack it) |
| 4 | The ledger never goes negative under concurrent load, and charges match PRD §8.4 exactly | **PASS** | §3: DB CHECK constraint, 600-flow load test, the cost table compared with PRD §8.4 row by row, rehearsal charged 309 credits for 309 definite results |

## 2. Pipeline rehearsal (criteria 1 to 4, fake providers)

**Test:** `apps/worker/test/integration/gate2-pipeline.int.test.ts`. It boots the real `WorkerModule` against PostgreSQL and Valkey in `INTEGRATIONS_MODE=fake`. Nothing is mocked inside the app: every step goes through the real BullMQ queues and processors.

**Setup:**
- A workspace with `autoVerify` on and `autoResearch` off. Research uses the AI provider and is outside these criteria.
- A 600-credit PLAN grant.
- An ACTIVE ICP (Software; US and GB) with two persona segments. The ICP excludes the domain `competitor.example`.

**Planted before any admission:**
- Domain suppressions `orbital-payments.test` and `suppressed-import.test`.
- Address suppressions `blocked1..4@importco-01.test`.
- A company `saltmarsh-media.test` that the user marked `EXCLUDED`.

**Flow:**
1. Discovery from the ICP plan: 12 companies, up to 10 contacts each.
2. A 312-row CSV import targeted at the ICP: 300 good rows plus 12 planted rows (suppressed addresses, a suppressed domain, the excluded company), with a LEGITIMATE_INTEREST attestation.
3. Auto-verify runs, then scoring.

**Result (2026-12-05, 209 s):**

| Step | Numbers |
|---|---|
| Discovery | 35 new contacts. 1 suppressed company (orbital-payments). 3 excluded (competitor.example by the ICP, saltmarsh-media by the user, and the webmail domain) |
| Import | 300 imported. 8 suppressed (4 addresses and 4 on the suppressed domain). 4 skipped as `EXCLUDED_COMPANY` |
| Contacts and leads | 335 contacts, 335 leads on the active ICP |
| Verified and scored | **257** leads are VALID and scored. Every lead has a score and a tier: A 150, B 171, C 14, D 0 |
| Suppressed or excluded admitted | **0**: no contact on a banned domain or address. Only INVALID and DISPOSABLE results the verifier itself suppressed afterwards match the list |
| Provenance missing | **0** out of 335 contacts (email, first name, last name, title, country) |
| Credits | 309 VERIFICATION reservations settled at 1 credit each, one per definite result. 26 UNKNOWN results were released. No reservation was left held, no grant went negative, and no other action was charged |

The tier spread is skewed to A and B because the fake data was built to match this ICP. Real data will score lower.

**Caveat:** the fake verifier marks about 76% of addresses VALID. Real B2B lists often come in lower, so a real run needs about 300 to 350 contacts and the same number of credits to end with 200 VALID leads (§5).

## 3. Credit ledger (criterion 4)

**Database guarantee.** `credit_grants_balance_chk` (core migration) enforces `0 ≤ remaining ≤ granted` on every grant row, and `usage_ledger_quantity_chk` forbids negative charges or shortfalls. Whatever the code does, the stored balance can never be negative.

**Cost table.** `CREDIT_COSTS_MILLI` in `packages/core/src/platform/billing/plans.ts` is compared row by row with PRD §8.4 (written out separately in the test):

| Action | VERIFICATION | AI_DRAFT | AI_REPLY | RESEARCH | WEBSITE_ANALYSIS | ICP_GENERATION | SCORE_ADJUST |
|---|---|---|---|---|---|---|---|
| Credits | 1 | 1 | 1 | 2 | 20 | 5 | 0.2 |

The free allowances (first website analysis, first 3 ICP generations) are applied before a reservation, so they never reach the ledger.

**Load test.** `packages/core/test/integration/credit-load.int.test.ts` runs 600 reserve → settle / partial settle / release flows.
- **Setup:** two workspaces, each with three grants that expire at different times (TRIAL 20, PLAN 100, PACK 50). The flows run 16 at a time per workspace, and about 25% replay an earlier idempotency key (a retried job).
- **During the run:** a sampler checks the grant and balance invariants. The run took 18.9 s.
- **Asserted afterwards:**
  - one ledger row per accepted key, and every replay got the same reservation (no double charge);
  - no reservation was left held;
  - every settled row is exactly the PRD price, or half of it for the partial-settle case, with no shortfall;
  - the grants paid exactly what the ledger settled, which also matches the sum of the `grant_debits`;
  - some reservations were refused with `INSUFFICIENT`, so the load really hit the limit;
  - the trial grant (soonest to expire) is used up before the pack.

**Finding: pool exhaustion under an unbounded burst (R4).**
- **What happens:** each in-flight `reserve` holds a database connection while it waits for the workspace's advisory lock. Hundreds of simultaneous reservations in one workspace exhausted the Prisma pool, and calls failed with "Unable to start a transaction".
- **Why it is safe today:** it **fails closed**. Nothing is overspent, and the failed jobs retry. Phase 2 never does this either: one job per queue per workspace, through the `Fairness` lease.
- **Why it matters for Phase 3:** draft generation reserves per message, so it must keep the same bound.

## 4. Provenance (criterion 3)

**Rule (ADR-0047/0048/0049/0050):** every stored contact field has a `field_provenance` row that points at a `data_sources` row with type, provider, lawful basis and retrieval time.

**Evidence:**
- **Rehearsal:** 0 fields without provenance across 335 contacts admitted by discovery and import.
- **Dev database, 2026-12-05:** 30,019 contacts across all workspaces. Only 6 lack provenance:
  - 4 rows written directly by `prisma/seed.ts` (northwind `…000e00000005`; acme-growth `…000e00000002`, `…003`, `…006`);
  - 2 rows written directly by API integration test fixtures (`fixture-csv-import-*`).

  No contact created through an application path lacks it. Seed rows are local and staging only.
- **Per-path tests:**
  - manual add and edit record MANUAL provenance (records integration suite);
  - enrichment fills record ENRICHMENT provenance (enrichment suite);
  - discovery and import are covered by the rehearsal and their own suites.

**Gap (R7, low):** nothing in the database enforces this. A future write path that forgets provenance would only be caught by its tests. §5 query 3 lets anyone recheck at any time.

## 5. The owner's design-partner run (criterion 1, still to do)

The rehearsal shows the code path works. The criterion asks for a real design partner on real providers.

**Prerequisites:**
1. **Environment:** staging, or a local stack in `INTEGRATIONS_MODE=real`, with the Phase 2 branches deployed. Set the platform verifier key (`VERIFIER_API_KEY`) in the environment file, never in the repo.
2. **Provider checks:** `pnpm provider:check hunter` and `pnpm provider:check millionverifier` both pass.
3. **Hunter plan:**
   - Discover is free.
   - Domain Search uses Hunter searches. The free plan's monthly searches will not cover 300+ contacts, so use a paid Hunter month or add the partner's own CRM export as a CSV import (with the attestation).
4. **Credits:**
   - 200 VALID leads take roughly 300 to 350 verification credits; the 150 trial credits are not enough.
   - There is no Super Admin credit-adjustment screen yet (Phase 5). **Owner decision D3:** add an audited `ADJUSTMENT` grant by hand (a `credit_grants` row with `source = 'ADJUSTMENT'`, `granted_by_user_id`, `reason`, plus an `audit_logs` row `credits.adjusted` with actor type `SUPPORT`), or wait for a small audited CLI.

**Steps:**
1. The design partner signs up.
2. In onboarding: enter the website, review the profile, generate the ICP and activate it.
3. In Channels, add the partner's Hunter key.
4. Run discovery from the active ICP. Optionally, import the partner's CSV with the ICP selected.
5. Leave `autoVerify` on and wait until Find Leads shows no pending verification or scoring.
6. Spot-check 20 leads: does each score's reasons make sense for the partner, and are tiers A and B the people they would actually contact?
7. Run the metrics and paste the output into §5.1:

```
docker exec -i <postgres container> sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ws=<workspace uuid>' \
  < infra/scripts/gate2-metrics.sql
```

The script only reads, and prints counts and ids, never addresses. **Pass means:**
- §1 `verified_and_scored` ≥ 200 and `still_pending` = 0;
- §2a–2d return 0 rows;
- §3 `missing` = 0 for every field;
- §4a has no violation, §4b has `off_price` = 0, §4c `settled_paid` equals `debited`, and §4d is 0.

The script was run on the seed workspace (acme-growth) on 2026-12-05:
- §2 and §4 were clean, and `settled_paid` equalled `debited` (9,392 credits).
- §3 showed only the seed rows listed in §4.

### 5.1 Results of the owner's run

_Pending._

## 6. Suppression and exclusion (criterion 2)

### 6.1 Where the checks run

| Path | Suppression (address hash and domain, incl. subdomains) | Company EXCLUDED / DO_NOT_CONTACT | ICP exclusions | Charged? |
|---|---|---|---|---|
| Discovery (`discovery.runner.ts:351`, `:388`) | ✅ before the paid people search | ✅ | ✅ (plan `excludeDomains`, industries, countries) | Hunter searches on the customer's key only |
| CSV import (`import.runner.ts:312`, `:325`) | ✅ per row, before admission | ✅ (row reported `EXCLUDED_COMPANY`) | ❌ by design (ADR-0048: an import is the customer's own list) | No |
| Manual add and edit (`records.service.ts:718`) | ✅ (409) | n/a | ❌ by design | No |
| Verification request and auto-verify (`verification.service.ts:95`, `:180`) and runner (`verification.runner.ts:127`) | ✅ before the reservation | ✅ (F1 fixed) | n/a | 1 credit |
| Find email (`enrichment.runner.ts:146`) | ✅ the domain at request time and again before the call (F3 fixed); the found address after it (`:232`) | ✅ (F3 fixed) | n/a | Customer's Hunter key, 0 credits |
| Company enrichment (`enrichment.runner.ts:300`) | ✅ at request time and before the call (F3 fixed) | ✅ (status ACTIVE only) | n/a | Customer's Hunter key, 0 credits |
| Homepage research, manual and automatic (`enrichment.service.ts:151`, `auto-research.ts:68`) | ✅ before the reservation | ✅ | ❌ (see F5) | 2 credits, only when facts are found |
| Batched admission matching an existing contact (`contact-admission.ts:546`) | ✅ (checked per row first) | n/a | n/a | No. A matched contact that is not ACTIVE keeps its data but gets no new lead (F2 fixed) |
| Add to list (`lead-lists.service.ts:163`, `:173`) | ✅ address and company domain (F4 fixed) | ✅ (F4 fixed) | n/a | No |
| Restore a deleted contact (`records.service.ts:789`) | ✅ skipped as `SUPPRESSED` (F4 fixed) | n/a | n/a | No |

### 6.2 What the gaps meant (fixed 2026-12-05)

All four are fixed on `fix/gate2-suppression-gaps`, each with integration tests (§8). The first-pass analysis is kept below.

None of the gaps admits a suppressed or excluded person through discovery or import. These are the paths the criterion names, and the rehearsal shows they hold. The gaps are on later paths:
- **F1** can charge 1 credit to verify a contact whose company the user excluded after admission.
- **F3** sends a suppressed domain to Hunter on the customer's key. No credits, but it uses their quota and fetches data about a party who opted out.
- **F2** and **F4** put suppressed or excluded people into leads and lists. Phase 3 enrolls from lists, so these must be closed before enrollment exists, even though enrollment and send will check suppression again (SP rules).

## 7. Lawful basis, retention and DSAR (SECURITY §10, DATABASE_DESIGN §8)

### 7.1 Lawful basis and collection: matches the docs

**How each source records its lawful basis:**
- **Discovery:** records `PROVIDER_API` with `LEGITIMATE_INTEREST` (`discovery.runner.ts:46`).
- **CSV import:** an import cannot start without a lawful basis, a source description and the attesting user and time (ADR-0048). The basis is copied to every contact and to the import's `data_sources` row.
- **Manual add:** requires a lawful basis (ADR-0049).
- **Enrichment:** fills keep the contact's own basis.

**Collection rules (§10.4) hold:**
- data comes only from licensed provider APIs, imports with an attestation, and company-level homepage facts (robots-aware SafeFetch);
- no LinkedIn scraping and no SMTP probing;
- webmail rows are skipped at import and discovery.

**Logs and audit:** checked in P2.3 to P2.8 and again for this review. Audit rows carry counts and ids, never addresses, names or reason texts. Suppression audit rows carry no address.

### 7.2 Retention: Phase 2 data is covered; four rules have no job yet

**Rules that have a job** (all listed in the maintenance reconciler test):

| Data | Job |
|---|---|
| Crawled page text after 90 days | `crawled-page-content-purge` |
| AI run payloads after 30 days | `ai-run-payload-purge` |
| Provider call logs | `provider-calls-purge` |
| Soft-deleted records after 30 days | `records-deleted-purge` |
| Import files and error reports | `import-files-purge` |
| Email verifications after 12 months | `email-verifications-retention` |
| Expired research facts | `research-facts-expired` |
| Deleted workspaces | `workspace-purge-due` |

**Rules with no job** (R6):

| Data | Retention rule |
|---|---|
| Contacts never contacted | 12 months, after an in-app notice |
| `sessions` and `user_tokens` | 7 days after expiry |
| `webhook_events` | 30 days |
| `audit_logs` | 24 months |

None of these is urgent: the earliest real data reaches 12 months in late 2027. They are not scheduled in any ROADMAP phase, though.

### 7.3 DSAR readiness: not ready, and not scheduled

**R1. CMP-04 has no phase.**
- PRD CMP-04 (access, deletion and objection requests with a 30-day due date) is an **MVP** feature.
- SECURITY §10.3 requires it at MVP, and the GDPR and CCPA rows of §10.2 list "DSAR workflow" as their product control.
- No ROADMAP phase lists CMP-04.
- Until it exists, an erasure can only be done by hand in the database.

**R2. The Phase 3 schema blocks the documented erasure procedure** (DATABASE_DESIGN §8.3: redact messages, hard-delete the contact).
- These relations point at `contacts` with `onDelete: NoAction`: `campaign_recipients`, `conversations`, `messages`, `message_events`, `unsubscribes` and `meetings`. Once any outreach exists, step 3 (hard delete) fails.
- Message address columns are NOT NULL, so step 2 (redact the addresses) needs a placeholder value or a nullable column.
- These tables are empty today. Fixing them now is an expand-only change; after Phase 3 it becomes a data migration.

**R3. Suppression upserts cannot overwrite.**
- `SuppressionWriter.add` uses `createMany({ skipDuplicates: true })` (`suppression-writer.ts:66`).
- Erasure step 4 ("upsert a hash-only `ERASURE_REQUEST` row") cannot replace an existing row for the same hash. For example, an `INVALID_ADDRESS` entry would stay with its plaintext display address and the weaker reason.

**Smaller items for counsel or the owner:**

| ID | Item |
|---|---|
| C1 | `CUSTOMER_PROVIDED` is offered as a lawful basis. It describes a source, not a GDPR Art. 6 basis. Keep it with a note, or map it to LEGITIMATE_INTEREST or CONSENT |
| C2 | The import attestation text has no version. The country-policy attestations store `textVersion`; the import attestation stores only who and when |
| C3 | `INVALID_ADDRESS` suppressions keep the normalized address in plaintext forever (suppressions have no retention end). Consider keeping only the hash for this reason |
| C4 | Soft-deleted contacts with outreach history are "kept for the erasure procedure" with no end date (DATABASE_DESIGN §8.1). They need a bounded period |
| C5 | An import's `source_description` (the Art. 14 source disclosure) is stored but not shown in the contact's data sources panel |

## 8. Risks and required fixes

### Before Gate 2 sign-off (small, Phase 2 scope): all fixed 2026-12-05

Fixed on `fix/gate2-suppression-gaps` with the tests listed; the Gate 2 rehearsal still passes.

| ID | Fix | Where | Test |
|---|---|---|---|
| F1 | Skip contacts whose company is `EXCLUDED` or `DO_NOT_CONTACT` in the verification request, the auto-verify sweep and the runner (released, never charged) | `verification.service.ts:66`, `:166`; `verification.runner.ts:117` | Verification integration test: an excluded company's contact gets no reservation |
| F2 | When batched admission matches an existing contact that is not ACTIVE, do not create a lead | `contact-admission.ts:546` | Import and discovery tests with a matched `DO_NOT_CONTACT` contact |
| F3 | Check domain suppression before the Hunter call in find-email and company enrichment | `enrichment.runner.ts:146`, `:300` | Enrichment tests: the fake provider records no call for a suppressed domain |
| F4 | Add to list skips suppressed people and contacts of excluded companies (reported as skipped). Restore skips suppressed contacts | `lead-lists.service.ts:163`, `:173`; `records.service.ts:789` | Lead list and records tests |

### Before any Phase 3 sending code

| ID | Risk | Required action |
|---|---|---|
| R1 | DSAR (CMP-04, MVP) is in no phase | **Owner decision D1:** schedule it. Recommended: Phase 3, next to the unsubscribe work, so erasure is designed with the message tables |
| R2 | Erasure is blocked by `NoAction` FKs and NOT NULL addresses in the Phase 3 tables | An ADR on erasure (redact or delete per table, FK actions) and an expand-only migration before Phase 3 writes rows |
| R3 | Suppression writes cannot upgrade or redact an existing row | Give `SuppressionWriter` an upsert that upgrades the reason and drops the plaintext address for `ERASURE_REQUEST` and `OBJECTION` |
| R4 | An unbounded burst of reservations in one workspace exhausts the connection pool (fails closed) | Phase 3 draft generation keeps one job per workspace (Fairness), or reservations get a lock-wait timeout |
| R5 | Foreign keys without indexes make cascades slow: deleting a fixture workspace with 10k contacts took 4.16 s (EXPLAIN ANALYZE, rolled back), mostly per-row FK checks on `unsubscribes` and `email_verifications`. `app_user` has a 15 s `statement_timeout` | Expand-only migration adding the missing `(workspace_id, contact_id)` indexes before Phase 3 multiplies rows. `workspace.purge` is batched, so this is a performance risk, not a correctness one |

> **Resolved 2026-12-08 (ADR-0059):** R1 (CMP-04 built before P3.4), R2 (participants null the `NoAction` links and redact kept rows; `messages.from_email` nullable; column-level UPDATE grants on the event logs), R3 (`SuppressionWriter.protect`: insert or upgrade, never downgrade, plaintext dropped for `ERASURE_REQUEST`) and R5 (the missing `(workspace_id, contact_id)`, `lead_id`, `recipient_id` and `message_id` indexes, migration `20261212100000_dsar_erasure`). R4 stays with Phase 3 draft generation. C4 is now a follow-up: contacts with outreach history can be redacted, so their "kept for the erasure procedure" period can be bounded.

### Later (schedule, not blocking)

| ID | Item |
|---|---|
| R6 | Retention jobs for never-contacted contacts, sessions and tokens, `webhook_events` and `audit_logs` (§7.2). Add them to a ROADMAP phase (Phase 5 or 6) |
| R7 | A nightly provenance check (query 3 of the metrics script as a reconciler metric) so a missed write path shows up |
| F5 | Automatic research ignores ICP exclusions, and a manual tier override to A/B triggers it. With the default weights an ICP-excluded company cannot reach tier B (fit 0 caps the score at 50). Custom weights can let it through and cost 2 credits. Check the ICP exclusion in `AutoResearch.request` |

## 9. Decisions for the owner

| ID | Decision |
|---|---|
| D1 | **Decided 2026-12-05:** CMP-04 (DSAR) and the erasure ADR (R1, R2) go into Phase 3, before P3.4 (ROADMAP updated) |
| D2 | **Decided 2026-12-05:** F1 to F4 fixed first (done), then P3.1. R3 to R5 come at the start of Phase 3 |
| D3 | How the design-partner workspace gets the roughly 350 credits for the real run: a manual audited `ADJUSTMENT` grant, or a small audited CLI first (§5) |
| D4 | The counsel items C1 to C5 |
| D5 | **Decided 2026-12-05:** keep the two leftover `fixture-csv-import-*` dev workspaces |

## 10. How to reproduce

```
pnpm infra:up && pnpm db:deploy
cd packages/core && npx vitest run --config vitest.integration.config.ts test/integration/credit-load.int.test.ts
cd apps/worker && npx vitest run --config vitest.integration.config.ts test/integration/gate2-pipeline.int.test.ts
```

Both tests run in the CI integration jobs with the rest of their suites. The rehearsal takes about 3.5 minutes, so run it alone when nothing else is using the test queues.
