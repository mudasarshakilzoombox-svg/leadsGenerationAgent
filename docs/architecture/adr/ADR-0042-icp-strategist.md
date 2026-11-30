# ADR-0042: ICP Strategist: generations, lineages, versioning and the taxonomy (P1.3)

- **Status:** Accepted · **Date:** 2026-11-30 · **Implements:** PRD ICP-01 to ICP-03, 05-ai-orchestration §3–§4 and §11, 15-ai-security-controls (PRE-12, OUT-03, OUT-16, ACT-ICP), AGENTS.md rule 4 · **Amends:** PRD ICP-01 AC2 and AIC-OUT-16 (countries, owner decision), DATABASE_DESIGN `icps` (lineage)

## Context
P1.3 turns a confirmed business profile into ideal customer profiles (ICPs) that the user
reviews, edits, versions and activates.

Schema v1 had `icps` (with `version` and `previous_version_id`) and `target_segments` (the
designed `icp_personas`). Several things were still missing:
- a record of a generation run (status, hints, credits);
- a way to enforce "one ACTIVE version per ICP";
- a vocabulary for filters;
- the trigger for "propose ICPs after the profile is confirmed".

## Decision
1. **`icp_generations`** (owner `icp`): one row per ICP Strategist run.
   - It holds the status (QUEUED → RUNNING → COMPLETED or FAILED), the trigger (AUTO or
     MANUAL), the hints, the credits and their reservation, the agent run, the ICPs it
     created, and errors.
   - Hints stay in the database; the `icp.generate` job (`ai` queue, `icp_<id>`) carries ids
     only.
   - A `icp-generation-stuck` reconciler re-drives or times out runs.
2. **Lineage.**
   - `icps.lineage_id` is the first version's id (a trigger fills it on insert).
   - Partial unique indexes allow one ACTIVE version and one open DRAFT successor per lineage.
3. **Versioning** (ICP-03):
   - A DRAFT is edited in place (If-Match).
   - Editing the ACTIVE version creates version N+1 as a DRAFT with copied personas. The
     ACTIVE version stays live; a second edit returns 409 with the open draft's id.
   - Activating any version archives the lineage's current ACTIVE in the same transaction
     (audited `icp.activated`). Activating an ARCHIVED version is a rollback; ARCHIVED versions
     are read-only.
   - Personas are rewritten in order only on drafts, which never have leads.
4. **Auto-generation after "Looks right"** (ICP-01 AC1, BIZ-03 AC3).
   - The business-profile module emits `business_profile.confirmed` after commit with
     `@nestjs/event-emitter` 12.0.3 (MIT, official NestJS, one small dependency; named in
     AGENTS.md rule 4).
   - The icp module listens and starts an AUTO generation when the profile has no ICPs yet.
   - Neither module imports the other's internals; the event name lives in
     `platform/events/domain-events.ts`.
5. **Credits** (same stub as ADR-0041):
   - The first 3 completed generations per profile are free (PRD §8.4); later ones reserve 5
     credits.
   - The stub approves in fake mode and refuses in real mode until the Phase 2 ledger.
6. **Taxonomy** (`packages/contracts/src/taxonomy.ts`):
   - about 60 industries;
   - employee and revenue ranges;
   - all ISO 3166-1 alpha-2 countries;
   - departments and seniorities.

   User edits are validated against it. AI proposals are free text, mapped onto it
   (AIC-OUT-16: exact, alias, then token overlap); values that do not map are dropped with a
   WARN.
7. **Countries (owner decision 2026-11-30).** The client chooses target countries from a
   dropdown of **all countries**. ICP geography is not limited by a country policy. Recipient
   country rules are applied where they matter, when sending (SendPolicy, Phase 3). This
   replaces "limited to allowed countries" in PRD ICP-01 AC2 and the country clause of
   AIC-OUT-16 for ICPs.
8. **`icp.generate` v1:**
   - advanced tier, 8k input / 4k output tokens, temperature 0.4, 90 s, billed by caller;
   - the profile and the hints are separate untrusted blocks;
   - AIC-PRE-12 (notes ≤ 500 characters, acceptable-use terms) runs at the API (422) and in
     the pipeline through the new `PromptModule.inputChecks`;
   - AIC-OUT-03 (offering ids) BLOCKs;
   - AIC-ACT-ICP allows exactly one effect: create DRAFT ICPs.
9. **Provider filters wait for Phase 2.** `provider_filters` stays `{}` until a data provider
   is chosen. The editor shows the matching-company estimate as unavailable (ICP-02 AC2 allows
   this).

## Results
- **Golden set:** 20 profiles from the fixture sites. The deterministic rubric scores each ICP
  1–5: vocabulary, relevance to the profile, persona specificity, concrete pains, rationale.
  A case passes at a mean of ≥ 4 (05 §11).
- **Fake provider:** 20/20.
- **OpenAI `gpt-6.2-sol`** (one run approved by the owner, 2026-11-30):
  - 17/20 cases pass, with a mean score of about 4.1/5;
  - about 23 s per generation (ICP-01 AC1: < 60 s);
  - US$0.33 for the set;
  - report in `docs/reviews/evals/icp.generate-v1-openai-2026-11-30.json`.
- **Possible rubric artefact (not verified):** most cases scored exactly 4. The vocabulary
  point requires at least one country, so the rubric may penalise the model for correctly
  leaving countries empty when no country hint exists. The report does not include per-ICP
  scores. Revisit with v2.

## Consequences
- Discovery (Phase 2) reads only ACTIVE versions; leads keep the version they were scored
  with ("Rescore with new version" arrives with scoring).
- The taxonomy is ours. Each data provider adapter maps from it.
