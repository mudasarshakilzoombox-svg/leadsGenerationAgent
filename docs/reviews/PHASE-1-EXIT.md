# Phase 1 exit review: business understanding

- **Reviewed:** 2026-12-01, on branch `review/phase-1-exit` (stacked on `feat/provider-framework`;
  P1.1 to P1.4 and P2.1 are pushed, **none merged yet**).
- **Criteria:** ROADMAP Phase 1 exit criteria. Phase 1 has no numbered gate: Gate 2 closes Phase 2.
- **Verdict:** **met, pending the owner's spot-check of the ratings.** One finding needs an owner
  decision (§3.1).

## 1. Exit criteria

| # | Criterion | Result | Evidence |
|---|---|---|---|
| 1 | 10 real websites analysed, at least 80% of fields rated "accurate or minor edit" by reviewers | **PASS (98.6% of fields in the 9 profiles; 88.8% counting the blocked site as all wrong)** | §2. Reviewer: Claude; owner spot-check pending |
| 2 | ICPs are editable, versioned and activatable | **PASS** | P1.3 (ADR-0042): structured editor, versioning (editing an active ICP creates the next version), activation with history and compare. API integration suite `icps.int.test.ts` and e2e `/icp` |
| 3 | Extraction eval passes | **PASS** | `website.extract` golden set 20/20 on OpenAI on 2026-11-29 (`docs/reviews/evals/website.extract-v1-openai-2026-11-29.json`) |

## 2. Live-site run (criterion 1)

**Method:** the production code path, run against live sites.
- **Crawl:** `WebsiteCrawler` over `SafeFetch` (robots-aware, at most 25 pages).
- **Context:** built the same way `AnalysisRunner` builds it.
- **Extraction:** `website.extract@v1` through the real `AiActionPipeline` with every AIC check, on
  OpenAI `gpt-6.2-sol`.

Nothing was written to the database. The sites are public B2B company sites of different kinds:
SaaS, agencies, a services firm, a merged brand.

**Cost:** US$0.69 for 13 extraction runs. A live site costs about US$0.06–0.07, about 3× a fixture
site, because real pages are longer.

| Site | Kind | Pages | Outcome | Latency |
|---|---|---|---|---|
| plausible.io | Analytics SaaS | 25 | Profile | 16 s |
| close.com | Sales CRM | 24 | Profile | 33 s |
| cal.com | Scheduling SaaS | 25 | Profile (first run: provider timeout, retry succeeded) | 26 s |
| posthog.com | Developer platform | 24 | Profile | 21 s |
| thoughtbot.com | Software consultancy | 25 | Profile | 29 s |
| metalab.com | Design studio | 25 | Profile | 18 s |
| pilot.com | Bookkeeping and tax services | 25 | Profile | 35 s |
| basecamp.com | Project management SaaS | 25 | Profile | 11 s |
| hotjar.com | Analytics (merged into Contentsquare) | 23 | Profile | 33 s |
| buttondown.com | Newsletter SaaS | 25 | **Blocked by AIC-OUT-03** (twice, same way) | 15 s |
| gusto.com | Payroll SaaS | 0 | **SITE_BLOCKED** (refuses our bot); replaced by hotjar.com | n/a |

**Ratings:**
- A = accurate as is.
- M = minor edit: a user would fix it in seconds.
- X = major edit or wrong.

Every claim that looked doubtful was checked against the crawled page text. They were all
grounded, including Hotjar's merger into Contentsquare, Plausible's MCP server, Pilot's Meridian
and thoughtbot's UK G-Cloud listing.

| Site | Summary | Value prop | Offerings | Industries | Target markets | Differentiators | Proof points | Tone |
|---|---|---|---|---|---|---|---|---|
| plausible.io | A | A | A | M¹ | A | A | A | A |
| close.com | A | A | M² | A | A | A | A | A |
| cal.com | A | A | **X**³ | M⁴ | A | A | A | A |
| posthog.com | A | A | A | M⁴ | A | A | A | A |
| thoughtbot.com | A | A | A | A | A | A | A | A |
| metalab.com | A | A | A | A | A | A | A | A |
| pilot.com | A | A | M⁵ | A | A | A | A | A |
| basecamp.com | A | A | A | M⁴ | A | A | A | A |
| hotjar.com | A | A | M⁶ | A | A | A | A | A |

**Totals:** 72 fields: 64 A, 7 M, 1 X. Ratings and run data are in
`docs/reviews/evals/website.extract-v1-openai-live-2026-12-01.json`.
- **98.6% accurate or minor edit** across the 9 profiles.
- **88.8%** if the blocked site counts as 8 wrong fields.
- Both clear the 80% bar.

**Notes:**
1. Only "SaaS" and "Ecommerce"; thin but correct.
2. "AI agents" appears twice, once as a product and once as a service.
3. 10 of the 12 "offerings" are features of the one scheduling product (Out of office, Seats,
   Webhooks, ...). The user would delete most of the list.
4. Some industries come from a single case-study customer's industry (cal.com "HRS" from Deel,
   PostHog "Science" and "Social network" from ResearchGate) rather than from markets the company
   targets.
5. "Integrations" is listed as a product.
6. Platform capabilities (Error Analysis, Speed Analysis) are listed as separate products.

## 3. Findings

### 3.1 One bad page citation fails the whole analysis (decided 2026-12-02: repair once)
- **Owner decision (2026-12-02):** add the repair attempt. Implemented in
  [ADR-0045](../architecture/adr/ADR-0045-output-check-repair.md): one repair call that names the
  bad ids; every output check runs again; a second BLOCK stays a BLOCK.
- **What happened:** Buttondown was blocked twice. The output cited a page id that was never
  sent, so AIC-OUT-03 (referential integrity) returned BLOCK.
- **Why that matters:** the spec says BLOCK (15-ai-security-controls, ADR-0041), and
  `AnalysisRunner` retries only transient failures. A real customer with this site would get
  "analysis failed" and the manual-entry fallback, after paying for the extraction.
- **Recommendation:** keep BLOCK for invented ids, but give `website.extract` one repair attempt
  that names the bad id, the same way schema failures already get one repair. That needs a small
  ADR, because it changes AIC behaviour. The alternative is to drop invalid citations from the
  output instead of blocking. That is weaker, because a fabricated citation can hide an
  ungrounded claim.

### 3.2 Some sites refuse crawlers
- Gusto refused the crawl. This is expected and correct: we respect robots and blocks.
- The product already offers manual entry and pasted text (BIZ-03 fallbacks). Nothing to fix.
  Expect this for a share of large-company sites.

### 3.3 Offerings granularity (prompt v2 candidate)
- **The problem:** feature-rich SaaS sites get features listed as offerings (§2 notes 3, 5, 6).
  Industries are sometimes taken from case-study customers (note 4).
- **Recommendation:** for `website.extract@v2`, say that offerings are things sold separately,
  and that industries come from markets the company says it serves. Add cal.com- and
  PostHog-style sites to the golden set first. Needs `pnpm ai:eval` and a version bump (AGENTS.md).

### 3.4 Live sites are bigger than fixtures
- **What we saw:**
  - Live extraction takes 11–35 s and about US$0.06–0.07 per site.
  - Hotjar hit the input cap (AIC-PRE-06: truncated to fit).
  - One transient provider timeout happened (cal.com, succeeded on retry).
- **Impact:** within the 90 s task timeout and the credit price. Worth watching in `ai_runs` once
  real users arrive.

## 4. Owner actions
1. **Spot-check the ratings.** Open 2 or 3 of the sites above and compare them with the table. If
   you agree, sign below.
2. ~~Decide on finding 3.1~~: decided 2026-12-02, repair once (ADR-0045).

**Signed off by:** _pending (owner)_
