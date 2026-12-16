# ADR-0064: Quick start, Approve all that pass and lead refill

- **Status:** Accepted · **Date:** 2026-12-12
- **Implements:** PRD CAM-13 (Quick start), CAM-14 (lead refill), APR-01 AC5 (Approve all that
  pass). These are Phase 3 additions the owner asked for on 2026-12-12; they are recorded in
  ROADMAP as P3.7.
- **Amends:**
  - ADR-0058 §2: the 2026-12-09 rule "step-1 drafts only on a person's click" gets two exceptions,
    a Quick start and a refill.
  - DATABASE_DESIGN: new table `campaign_lead_runs`; new column `message_drafts.injection_suspected`.
  - 06-background-jobs: the `campaign.lead-run` job, and the `campaign-lead-runs` and
    `campaign-lead-refill` reconcilers.
  - 15-ai-security-controls: the passing bar reads AIC-OUT injection suspicion.
- **Owner decisions (2026-12-12):**
  1. **The quality bar is a button.** "Approve all that pass" is a one-click human approval at L1.
     PRD L2 sample approval stays V1.
  2. **Refill is automatic within a monthly credit cap per campaign.** The owner gets an email for
     each refill.
  3. **Refill writes step-1 drafts automatically**, inside the cap. The drafts wait for approval.
     The 2026-12-09 rule stays for every other case.

## Context
A new user reached a sending campaign only after about ten manual steps: Find Leads, start a run,
wait, open the wizard, enroll, pick senders, Generate drafts, then review every draft one by one.
Comparable products get there in minutes. The owner asked for three things:
- a shorter path to the first campaign;
- bulk approval with a quality bar;
- optional lead refill.

Each had to keep the existing safety rails:
- a person approves every email;
- credits are reserved before they are spent;
- suppression, verification, the country policy and the enrollment rules all still apply.

## Decision

### 1. One stage machine for Quick start and refill
- **New table `campaign_lead_runs`**, owned by `campaigns`. Columns:
  - `kind`: QUICK_START or REFILL;
  - `status`: FINDING → PREPARING → ENROLLING → DRAFTING → DONE, or FAILED or CANCELED;
  - `discovery_run_id`, `actor_user_id` and `tiers`;
  - `credit_budget` (refill only) and `preparing_since`;
  - counters `found`, `enrolled` and `drafts_queued`;
  - `failure_code`.

  Keys and indexes:
  - foreign keys are composite and cascade from the campaign and the discovery run;
  - a partial unique index allows one open run per campaign.

  The table holds ids and counters only, so `ERASURE_COVERAGE` lists it as holding no personal
  data.
- **`LeadRunAdvancer.advance(workspaceId, leadRunId)`** runs the current stage. Each stage commits
  before the next one starts, and repeating a stage is safe:
  - **FINDING** waits until the discovery run ends.
  - **PREPARING** waits until none of the run's leads is pending verification or scoring. With
    auto-verify on, never-verified addresses also count as pending. After 30 minutes it goes on
    with what is ready, and unverified contacts are skipped by the enrollment rules. The counts
    come from prospecting's `discoveryRunReadiness`.
  - **ENROLLING** calls `EnrollmentsService.enroll` with the new source
    `{kind: 'discoveryRun', discoveryRunId, tiers}`. It adds only the leads that run created, under
    the usual skip rules (suppression, email status, country policy, disqualified, live elsewhere).
  - **DRAFTING** calls `DraftGenerationService.generate` for step 1, limited to those leads. Leads
    that already have a live draft are skipped. It reserves credits as before; L0 renders
    templates at 0 credits.
- **The run acts as its user.** Every stage calls `WorkspaceAccessService.forUser(actorUserId)`
  again and checks the permissions that stage needs. The run ends FAILED for these reasons:
  - `ACTOR_NO_ACCESS`: the user lost membership or a permission;
  - `NO_CREDITS`: there are not enough credits for the drafts;
  - `CAMPAIGN_UNAVAILABLE`: the campaign was archived, completed or deleted;
  - `DISCOVERY_FAILED` or `DISCOVERY_CANCELED`: the lead search failed or was canceled;
  - `START_FAILED`: the search could not be started.
- **Triggers:**
  - the `discovery_run.finished` listener;
  - the job `campaign.lead-run` on the `discovery` queue (ids only);
  - the `campaign-lead-runs` reconciler, which re-enqueues open runs idle for more than 5 minutes.

  PREPARING re-enqueues itself with a 60-second delay. The job id is
  `leadrun_{id}_{trigger}_{minute}`, where the trigger is `start`, `discovery`, `poll` or `sweep`.
  Repeats of one trigger within a minute collapse into one job. Without the trigger in the id, the
  wake-up from a search that finished in the minute it started would be swallowed by the earlier
  start job, which BullMQ keeps as completed.
- **Emails:**
  - `campaign.lead_run_done`: found, enrolled, and drafts waiting with how many pass the bar;
  - `campaign.lead_run_failed`: the reason and what to do;
  - `campaign.lead_refill_stopped`.

  They go to the run's user; for refills, also to the Owner. They carry ids only.
- **Audit actions:** `campaign.quick_started`, `campaign.lead_run_finished`,
  `campaign.lead_run_failed`, `campaign.lead_refill_changed` and `campaign.lead_refill_stopped`.

### 2. Quick start (CAM-13)
- **Estimate.** The web reuses `POST /discovery-runs` and `PATCH /discovery-runs/:id`. Nothing is
  created in campaigns yet. The size picker sets `plan.maxCompanies` to 25, 50 or 100.
  `quickStartCredits` in contracts gives the upper bound by item, from the plan catalog costs:
  - discovery: 1 credit per contact on our key, 0 on the customer's key;
  - verification: 1 credit per contact;
  - step-1 drafts: 1 credit per lead, 0 for L0.
- **`POST /campaigns/quick-start`** checks:
  - `campaigns.edit` on the route, plus `prospects.discover` and `drafts.generate` in the service;
  - a verified email and an `Idempotency-Key`.

  It then works in two steps:
  1. One transaction creates the Draft campaign with the default window and sequence, sets the
     caller's own CONNECTED mailboxes as senders with equal weights (at most 40), creates the run
     in FINDING and writes the audit row.
  2. After commit it calls `DiscoveryService.start`. Its errors (`CONFIRMATION_REQUIRED`,
     `CREDENTIAL_SOURCE_CHANGED`, `CREDITS_INSUFFICIENT`) mark the run FAILED `START_FAILED`. They
     are returned with `campaignId` and `leadRunId`, and the campaign stays a Draft.

  The service also checks:
  - the discovery run belongs to the same ICP (400 `icp_mismatch`);
  - it is still awaiting confirmation (409);
  - no other lead run uses it (409).
- **`GET /campaigns/:id/lead-run`** returns the latest run with the discovery run's live counters.
  The campaign page polls it every 5 seconds while the run is open.

### 3. Approve all that pass (APR-01 AC5)
- **The bar.** A draft passes when all of these hold:
  - its status is `NEEDS_REVIEW`;
  - it has no blocking issue and **no warning**;
  - `injection_suspected = false`.

  The new column `message_drafts.injection_suspected` stores the pipeline's AIC-OUT flag;
  until now that flag was only on `ai_runs`.
- **`POST /campaigns/:id/drafts/approve-passing`** takes `{stepId?, expectedCount}`:
  - It has the same guards as bulk approve: `drafts.approve`, Members only in campaigns they
    created, and the footer check.
  - It approves in batches of 500, up to 5,000 per request, and says how many are left.
  - Each update repeats the bar in its `where`, so a draft edited at the same moment is never
    approved by mistake.
  - If the passing count is more than 10% above `expectedCount`, it returns 409
    `PASSING_COUNT_CHANGED` and approves nothing.
  - It audits `draft.bulk_approved` with `mode: 'passing'` and the counts left out.
- `GET drafts/summary` adds `passing` and `suspected`.

### 4. Lead refill (CAM-14)
- **Setting.** The setting lives in `campaigns.settings.leadRefill`, the existing JSON column, so
  it needs no migration. It holds:
  - `enabled`, `monthlyCreditCap` (10 to 20,000, default 300) and `tiers`;
  - `enabledByUserId`, `enabledAt` and `credentialSource`;
  - `stoppedReason` and `stoppedAt`.
- **`PUT /campaigns/:id/lead-refill`** with If-Match. This is a separate route rather than a
  `PATCH /campaigns/:id` field, because turning refill on needs permissions that the campaign PATCH
  does not. It requires:
  - `campaigns.edit` and a verified email;
  - `prospects.discover` and `drafts.generate` when turning refill on.

  The setting can be changed in Draft, Pending approval, Scheduled, Active and Paused. The cap and
  tiers of an enabled refill are part of the launch config hash: a change after approval sends the
  campaign back to Draft. Each save records who turned refill on and whose key was in use at that
  time.
- **Trigger.** The `campaign-lead-refill` reconciler runs in the maintenance sweep. It looks at
  Active campaigns with refill on and no open run. Their leads waiting for the first email
  (PENDING, or ACTIVE at step 0) must be fewer than 2 days of capacity, where capacity is the
  smaller of the campaign's daily cap and the summed limits of its connected senders. A refill
  starts when the month still has room.
- **Budget.** The rules live in pure domain code (`decideRefill`, `sizeRefillPlan`) with unit
  tests:
  - `creditsPerLead` is the worst case for one new lead.
  - `creditBudget` = `min(monthly room, 3 days of capacity) × creditsPerLead`.
  - The search plan is sized so that `maxCompanies × contactsPerCompany` stays within the contacts
    the budget can pay for.
  - The month's use is the sum of `credit_budget` over this UTC month's refills. That overstates
    real spend, so the cap is never exceeded.
  - With room for fewer than 5 leads, no refill starts that month; refill stays on.
- **Start.** The reconciler starts a refill with
  `DiscoveryService.create → update(plan) → start({confirmed: true})` as `enabledByUserId`; the cap
  was the confirmation.
  - If the start fails, the run ends FAILED `START_FAILED` with a 0 budget.
  - Provider or rate-limit errors are retried at the next sweep.
  - A refill does not start while the ICP already has a search queued or running.
- **Stops.** Refill sets `enabled: false` and records a reason, with an email and an audit row,
  for these reasons:
  - `ICP_TAPPED`: a refill added fewer than 5 leads;
  - `ACTOR_NO_ACCESS`: the user who turned it on lost access;
  - `NO_ACTIVE_ICP`: the ICP has no active version;
  - `CREDENTIAL_SOURCE_CHANGED`: our key replaced the customer's;
  - `RUN_FAILED`: a refill failed.

  Being off keeps a stopped campaign out of the sweep's batch. A person turns refill on again.
  Kill switches, standing and the credit ledger keep applying through the existing services.

### 5. Web
- `/campaigns/new` has two tabs: **Quick start** (the default) and **Step by step** (the wizard).
- The campaign page shows a **Preparing your campaign** card while a run is open, and a **Lead
  refill** card. The wizard's Leads step has the refill editor.
- The review queue has an **Approve all that pass (N)** bar with a confirmation dialog.
- Entry points to Quick start:
  - "Start a campaign" on an active ICP;
  - "Start your first campaign" at the end of onboarding;
  - the checklist's launch item.

## Consequences
- The first campaign is two screens away from an active ICP. A person still approves every email.
- Refill can spend credits while nobody is looking, but only within a cap the user set. Each refill
  sends an email and writes an audit row, and refill stops itself when it stops being useful.
- Contacts without a known country still need the warning-countries attestation (CMP-02) before
  they can be enrolled. A Quick start on such leads can end with 0 enrolled; the done email says so.
- Gaps:
  - the run does not store skip reasons per lead (the enrollment preview shows them);
  - cancelling an open run is not offered yet.
