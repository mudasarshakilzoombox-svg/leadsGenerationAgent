# ADR-0052: Lead scoring v1: deterministic scores, tiers, overrides, rescoring and lists (P2.8)

- **Status:** Accepted · **Date:** 2026-12-04
- **Implements:** PRD SCO-01 (deterministic score with weights and tiers), SCO-02 (breakdown with reasons),
  SCO-03 (tier override and disqualify), SCO-04 (rescore on an ICP change, with ICP-03 AC2), SCO-05 (lead
  lists from scored leads) and the automatic homepage research that ADR-0050 decision 3 deferred to this step
  (ENR-04 AC1). Amends ARCHITECTURE §4 and §8 (the `scoring` module and queue), 06-background-jobs §2,
  DATABASE_DESIGN §5.3 (leads as implemented) and SECURITY §3.2 (`contacts.edit`).
- **Out of scope:** the AI adjustment (SCO-06) and engagement scoring (SCO-07), both V1; enrollment from lists
  (Phase 3).

## Context
Leads (one per contact and ICP version) were created by discovery, CSV import, manual add and "add to list",
but nothing scored them: `leads.score` and `leads.tier` stayed null, `lead_scores` was empty outside the seed,
and `icps.scoring_weights` was unused and not even copied to a new ICP version. The docs named a `scoring`
module that owned leads and lists and two jobs (`score.lead`, `score.rescore-icp`), but did not say how an
override is stored, what disqualify does to the stage, or which leads a "rescore with the new version" moves.

## Decision

### 1. Module and ownership
A new `scoring` module (`packages/core/src/modules/scoring`) owns the scorer, the runner, the override and
disqualify use cases and the `scoring` queue. `MODEL_OWNERS` already listed it for `leads` (shared with
prospecting, which creates leads), `lead_scores` and `lead_activities`. Lead lists stay in `prospecting`, as
ADR-0049 built them.

### 2. The scorer (pure domain, `SCORING_VERSION = 'v1'`)
`scoreLead(company, contact, icp)` returns `{score, tier, segmentId, breakdown}`:
- **Fit** (company against the ICP's firmographics): industry 35, size 25, country 20 (HQ, else the contact's
  country), revenue 10, technologies/keywords 10. Only criteria the ICP sets count, renormalised. MATCH = 1,
  PARTIAL or UNKNOWN (value missing) = 0.5, MISS = 0. An exclusion (industry, country or domain) makes fit 0.
  An ICP with no company criteria gives 50 with the reason "ICP sets no company criteria".
- **Persona** (best persona of the ICP): title keyword (whole word, case-insensitive) 60, seniority 25,
  department 15. A missing value gets half credit; a persona that sets no seniority or department gives full
  credit for that part. The best persona's segment becomes `leads.segment_id` (only if something matched). No
  personas gives 50.
- **Data quality**: email VALID 50, CATCH_ALL 30, UNVERIFIED/UNKNOWN 20, ROLE 10, otherwise 0; title 15;
  company domain 15; LinkedIn URL 10; country 10.
- **Score** = weighted sum with the ICP's weights (default 50/30/20, integers that add up to 100, validated by
  `ScoringWeightsSchema`). **Tiers:** A ≥ 80, B ≥ 60, C ≥ 40, D below.
- **Breakdown** `{fit, persona, dataQuality, intent: null, engagement: null, aiAdjustment: null, weights,
  reasons[], inputHash, schemaVersion: 1}`. Reasons are `{component, code, outcome: MATCH | PARTIAL | MISS |
  UNKNOWN, text}` with server-written text ("Industry matches: Software", "Company size 40 within 11–50",
  "Title 'Head of Ops' matches persona 'Operations leader'", "Email verified").
- `inputHash` is a SHA-256 of the normalised inputs, weights, ICP version and scoring version. An unchanged
  hash adds no history row, which makes rescoring idempotent.

### 3. Storage (expand-only migration `20261208100000_lead_scoring`)
- `leads.tier_override` (`lead_tier`), `override_reason` (≤ 500), `overridden_at`, with the existing
  `overridden_by_user_id`. **`leads.tier` always holds the effective tier** (override, else computed), so
  every existing tier filter, sort and index keeps working; the computed tier is the latest `lead_scores`
  row. The unused `score_override` column stays untouched.
- `leads.score_requested_at` with `DEFAULT now()`: every insert path marks a new lead pending with no code
  change, and existing leads were backfilled for their first scoring. Partial index
  `leads_score_pending_idx (workspace_id, icp_id) WHERE score_requested_at IS NOT NULL`.
- `lead_activity_type` gains `TIER_OVERRIDDEN`. `disqualified_reason` gets a 500-character CHECK (NOT VALID,
  so old rows are not rechecked).
- `lead_scores` keeps one row per change: score, tier, breakdown, `scoring_version`, `icp_version`.

### 4. The runner and its triggers
- **One job name, `score.lead`, on a new `scoring` queue** (concurrency 2, one job per workspace through the
  shared `Fairness` lease, the Phase 2 pattern). It drains a workspace's pending leads in batches of 500 (up to
  20 batches per job, then re-enqueues). `score.rescore-icp` is not needed: a rescore only marks leads pending.
- **Pending** means `score_requested_at IS NOT NULL`, or never scored, or the contact's or company's
  `updated_at` is later than `scored_at`. Leads of deleted contacts are cleared without scoring.
- Per batch: one read of leads, contacts, companies, ICPs and personas; the pure scorer; one `UPDATE … FROM
  (VALUES …)` that sets score, effective tier, segment and `scored_at`, and clears the marker unless it was set
  again during the batch; `lead_scores` and `SCORED` activity rows only where the hash changed.
- **Triggers:** `ScoringJobs.enqueue` after the events `discovery.finished`, `import.finished`,
  `contact.email_set` and a new `lead.inputs_changed` (records create and edit, list adds that create leads),
  and directly from the verification and enrichment processors when they changed data (the worker has no
  event bus). The `scoring-pending` reconciler enqueues any workspace with markers older than 2 minutes.
- **Performance:** 1,000 leads score in well under a minute (SCO-01 AC3), asserted in the core integration
  suite.

### 5. Override, disqualify, rescore (API, `contacts.edit`)
- `PUT /leads/:id/tier-override {tier, reason}` sets the override and the effective tier; `DELETE` restores
  the latest computed tier. The override survives rescoring.
- `POST /leads/:id/disqualify {reason}` sets stage `DISQUALIFIED` and the reason, and writes a `DISQUALIFIED`
  activity with `{from}` (the previous stage). `POST /leads/:id/requalify` restores that stage. Both answer
  409 when the lead is already in the requested state.
- `POST /leads/rescore {icpId}` (202, at most 10 per minute per workspace): the ICP must be ACTIVE (409
  `ILLEGAL_STATE_TRANSITION`, reason `ICP_NOT_ACTIVE`). It moves leads of older versions in the lineage to the
  active version (one per contact; a contact that already has a lead on the active version keeps both, and the
  old one keeps its own version), clears their segment, marks every lead of the lineage pending and enqueues
  the job. `GET /icps/:id/scoring` returns weights, defaults and `{total, pending, onOlderVersions}` for the
  progress card; it is computed from the database, so it survives a reload.
- Every write is looked up by `{id, workspaceId}`, writes a lead activity and an audit row
  (`lead.tier_overridden`, `lead.override_cleared`, `lead.disqualified`, `lead.requalified`,
  `leads.rescore_requested`) with tiers, stages and counts, never the reason text.
- `contacts.edit` (Owner, Admin, Member) covers all of them; reads need membership only. No new permission.

### 6. Weights and versions
`scoringWeights` joins `IcpDetail` and the ICP PATCH. Editing the weights of an ACTIVE ICP creates the next
version like any other field, and a new version copies the weights (this fixes their reset).

### 7. Automatic homepage research for tiers A and B (ADR-0050 decision 3)
When a lead's effective tier enters A or B (and it is not disqualified), the runner emits `leads.top_tier`
after commit. The enrichment module's `AutoResearch` listener requests research for those companies when the
workspace setting **`autoResearch`** is on (default ON, like `autoVerify`), skipping companies that are
deleted, excluded, already pending, suppressed, or researched within 90 days. It reuses the existing runner:
a reservation per company, 2 credits settled only when facts are found, and a stop when credits run out. The
audit row is `companies.research_requested {count, automatic: true}`.

### 8. Read models and UI
- `LeadItem` gains `tierOverridden`, `scoringPending` and `topReasons` (two matches and a miss);
  `GET /leads?sort=score` sorts by score (nulls last) with a sort-bound keyset cursor. Contact detail leads are
  `LeadScoreCard`s: effective and computed tier, breakdown with weights and reasons, persona, override (with
  the name of the person), disqualified state, the last score rows and `scoringPending`.
- Web: the score cell with a reasons tooltip and Overridden/Disqualified badges; Find Leads sort, selection
  and bulk "Add to list" (≤ 500 leads); the contact's lead score card with Override tier, Clear override,
  Disqualify and Requalify; the ICP editor's weights with a live total and "Reset to defaults", and a "Lead
  scores" card with "Rescore" and live progress; the `autoResearch` toggle in Settings.

## Consequences
- Every lead gets an explainable score within a couple of minutes of any change to its inputs, and history
  grows only when the result changes.
- Tier filters and sorts read one column, whether the tier is computed or chosen by a person.
- Phase 3 enrollment can skip `DISQUALIFIED` leads and use tiers directly; SCO-06/07 add components to the
  breakdown without a schema change (the fields are already there as null).

## Alternatives considered
- **Storing the override as a score** (`score_override`). Rejected: SCO-03 overrides the tier, and a score
  override would need its own tier mapping.
- **A separate `score.rescore-icp` job.** Rejected: marking leads pending and draining them with `score.lead`
  gives one code path, one progress source (the markers) and the same fairness.
- **Scoring inside each admission transaction.** Rejected: it would slow discovery and imports and couple
  prospecting to scoring; markers keep scoring asynchronous and idempotent.
