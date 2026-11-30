# ADR-0041: Website Analyst: crawl, extract, progress (P1.1)

- **Status:** Accepted · **Date:** 2026-11-29 · **Implements:** PRD BIZ-01 to BIZ-03, 05-ai-orchestration §3–§4 and §11, 06-background-jobs §2 and §9, 15-ai-security-controls (OUT-03, OUT-15, ACT-WEB), ADR-0010, ADR-0022, ADR-0031 · **Amends:** ARCHITECTURE §API flow (no automatic `icp.generate`), ADR-0028 (polling interval), INTEGRATIONS.md (website reader)

## Context
P1.1 turns a website URL into a reviewed business profile. The docs left several things open or
in conflict:
- credits before the Phase 2 ledger (ADR-0037: refuse priced tasks; the prompt pack: a billing
  stub);
- three possible progress sources (`website_analyses` counters, `agent_runs.steps`,
  `background_jobs`);
- where page text lives (schema v1 had only a JSON column; DATABASE_DESIGN specifies
  `crawled_pages`);
- the polling interval (PRD: at least every 5 s; ADR-0028: back off to 10 s);
- whether a finished analysis starts ICP generation (ARCHITECTURE yes, BIZ-03 AC3 no).

## Decision
1. **Credits (owner, 2026-11-29).**
   - The first completed analysis of a profile is free (PRD §8.4). A failed one does not count,
     so retries after a failure are free.
   - Later analyses cost 20 credits. They are reserved when requested, settled when the result
     is merged, and released on failure or when the site is unchanged.
   - Until the Phase 2 ledger, a stub `CreditsService` (`modules/billing`) approves without
     charging in `INTEGRATIONS_MODE=fake` and refuses in `real` mode (402 `CREDITS_INSUFFICIENT`).
   - `website.extract` is marked `billedByCaller`, so AiActionPipeline does not reserve a second
     time (15 §158). The UI shows the cost before confirming (PRD l.860).
2. **Progress.**
   - The UI reads `website_analyses` (status, `pages_discovered`, `pages_fetched`) through
     `GET /analysis-runs/:id`.
   - `agent_runs` (new, owned by platform/ai) holds the steps crawl → clean → extract → persist
     and the total AI cost; `ai_runs.agent_run_id` now has its foreign key.
   - `background_jobs` stays for generic jobs (imports); `website_analyses.background_job_id`
     stays null.
3. **Page text** lives in a new `crawled_pages` table (≤ 100 KB per page). The
   `crawled-page-content-purge` reconciler nulls it once the analysis passes
   `content_purge_after` (finish + 90 days); URL, type, title and hash stay.
4. **Crawl** (SafeFetch only, no JavaScript executed):
   - robots.txt per RFC 9309: our token `LeadGenAgentBot`, longest match, a 4xx means allow all,
     and a 5xx or unreachable robots.txt means the site is unreachable. `Crawl-delay` is honoured
     up to 5 s.
   - Sitemaps: at most 2 roots, 3 child sitemaps and 500 URLs. Home-page links, then one more hop
     to fill slots left by skipped pages.
   - Same site = the host, with or without `www.`.
   - At most 25 pages, in priority order: home, about, products and services, pricing, case
     studies, contact, other, then blog. Per-type caps stop one type from filling the list.
   - At most 2 pages in flight per site. SafeFetch's 1 request per second per host is the polite
     delay.
   - Failures: `SITE_BLOCKED` (robots or 401/403/451), `SITE_UNREACHABLE`, `SITE_UNREADABLE`
     (under 400 readable characters). These make no AI call and cost nothing.
5. **HTML reading.** `htmlparser2` 12.0.0 (MIT, 4 small dependencies, no network) and our own
   boilerplate removal. We do not use cheerio (it pulls in undici) or `@mozilla/readability`
   (it needs a DOM such as jsdom). Hidden text (`hidden`, `aria-hidden`, inline `display:none`,
   `visibility:hidden`, `font-size:0`) is dropped and flagged.
6. **AI task `website.extract` v1:**
   - Standard tier, 30k input / 3k output tokens, temperature 0.2, 90 s.
   - Each page is its own `<untrusted_content source="website" id="pN">` block, capped at 12,000
     characters, in priority order.
   - New task-level OUT checks run inside the pipeline (`PromptModule.outputChecks`):
     - **AIC-OUT-03** blocks citations of page ids that were not sent;
     - **AIC-OUT-15** warns when an offering name or proof point is not found (token overlap
       ≥ 0.8) in the page it cites, and marks it unverified for review.
   - **AIC-ACT-WEB:** the only effect is writing the review state. Suspected injection marks
     everything unverified.
7. **Merge rules (BIZ-03 AC2):**
   - A field in `edited_fields` is never overwritten.
   - Otherwise a field takes the new value, unless the new extraction found nothing.
   - USER and archived offerings are never touched. AI offerings that are no longer found are
     archived, not deleted.
   - An unchanged site (same page hashes) reuses the last extraction, with no LLM call and no
     charge.
8. **Profile status:**
   - DRAFT → ANALYZING (first analysis only) → DRAFT (review) or FAILED.
   - Saving details by hand moves FAILED to DRAFT.
   - "Looks right" moves DRAFT to READY and writes the `business_profile.confirmed` audit entry.
   - **No automatic ICP generation** (BIZ-03 AC3 wins over ARCHITECTURE): P1.3 hooks onto the
     confirmation. No domain-event library was added for it.
9. **Jobs.**
   - A new `website` queue (concurrency 2) carries `website.crawl` (`crawl_<id>`, 5 attempts) and
     `website.extract` (`extract_<id>`, 4 attempts). Payloads are ids only, enqueued after commit.
   - Both are idempotent on the analysis status.
   - One analysis per workspace runs at a time, through a Valkey lease (`Fairness`); a busy
     workspace delays the job without using an attempt.
   - The `website-analysis-stuck` reconciler re-drives lost or stalled stages after 2 or 10
     minutes, and times them out after 30.
10. **Polling:** every 3 s, then every 5 s after 2 minutes (PRD BIZ-02 AC2 wins over ADR-0028's
    10 s).
11. **Fixture sites and golden set (owner, 2026-11-29).**
    - `packages/core/fixtures/sites/` holds 20 fictional company sites plus a JS-only shell.
    - They are the `website.extract` golden set. `cases.jsonl` is generated through the real
      crawler and cleaner, and a unit test fails when it is stale.
    - In fake mode they are also served on `https://<slug>.example` for local use. `.example`
      never resolves, so a fixture host can never shadow a real site.
    - Every other host is crawled for real, in fake mode too (owner's choice).
12. **Rubric (05 §11):**
    - Each field is rated exact, partial or wrong.
    - A case passes with ≥ 80% of fields accurate and 0 hallucinated offerings.
    - The task gate is ≥ 80% of cases.
    - CI runs the fake provider (plumbing).

## Results
- **Fake provider:** 17/20 cases (85%).
- **OpenAI `gpt-6.2-sol`** (one run approved by the owner, 2026-11-29): **20/20** cases, 138/140
  fields accurate, 0 hallucinated offerings. Mean 8.8 s per case, US$0.18 for the set.
  The report is in `docs/reviews/evals/website.extract-v1-openai-2026-11-29.json`.

## Addendum (P1.2, 2026-11-30)
- Archived profiles (`business_profiles.archived_at`) are read-only: edits, analysis, offering
  changes and confirmation return 409 until restored. Restoring checks the plan limit under the
  same advisory lock as creating.
- Editing an AI offering makes it a USER offering, so the merge rules above never overwrite it.
- Offerings are reordered with an exact-set `PUT …/offerings/order`; no drag-and-drop library
  (owner decision: up/down buttons).

## Consequences
- Credits are not charged anywhere until Phase 2; production refuses re-analysis until then.
- Sites that need JavaScript fall back to manual entry or pasted text (no hosted renderer).
- The ROADMAP Phase 1 exit check (10 real sites rated by reviewers) remains a manual task.
