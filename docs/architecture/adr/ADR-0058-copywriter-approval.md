# ADR-0058: Copywriter drafts, lint, review queue and launch approval

- **Status:** Accepted · **Date:** 2026-12-07
- **Implements:** PRD CAM-04 (AI drafts), CAM-05 (lint), APR-01 (review queue), APR-02 (autonomy
  L0/L1), APR-03 (launch checks), APR-04 (launch approval); ADR-0017; roadmap P3.3.
- **Amends:** ARCHITECTURE API catalog (Drafts, Launch rows) and §7.6 (launch checks run on submit,
  approve and launch), 05-ai-orchestration (the `draft.generate` task, keepable blocks), 15-ai
  security controls (the draft row), DATABASE_DESIGN (`message_drafts`, `campaigns` columns),
  SECURITY §3.2 footnote ² (who approves drafts), PRD CAM-04 (Batch API deferred) and APR-02 (L0
  suggestions deferred).
- **Owner decisions (2026-12-07):**
  1. **Launch for real.** Launch and Approve move the campaign to Scheduled or Active. Sending waits
     for P3.4; Pause and Resume stay "coming soon".
  2. **A draft that still fails a blocking lint check after one repair is kept, free.** It is stored
     with its issues highlighted and cannot be approved until edited. Its credit is released.
  3. **Reject a draft = don't email this lead.** The draft becomes REJECTED and the enrollment
     STOPPED (`draft_rejected`), which frees the lead. Regenerate covers "try another version".
  4. **L0 = per-step templates with merge fields, at 0 credits.** "Suggest improvements" for L0 is
     "coming soon".

## Context
P3.2 left a complete Draft campaign with Generate drafts, Launch and Submit for approval disabled.
P3.3 writes the emails, lints them, lets a person review them, checks everything a launch needs and
adds the Member → Admin approval of ADR-0017. The PRD, 05-ai-orchestration and 15-ai-security
controls describe the pieces but disagree in places (severity of some checks, timing, who approves);
this ADR records how they are resolved, by PRD precedence.

## Decision

### 1. Generation (CAM-04)
- **Timing.** "Generate drafts" (Review step) writes the **first step** for every enrolled lead
  without a live draft. Later steps come from the `draft-generation-due` reconciler: Active
  campaigns whose next step is due within 48 h, so drafts land at least 24 h ahead (CAM-04 AC3). It
  stays inert until the P3.4 scheduler sets `campaign_recipients.next_action_at`. The provider Batch
  API (05 §9) is deferred; jobs run on the `ai` queue (`draft.generate`, ids only).
- **Rows first.** The API creates `PENDING_GENERATION` rows in one transaction (the partial key
  `message_drafts_one_live_key` covers PENDING_GENERATION, NEEDS_REVIEW and APPROVED) and enqueues
  after commit (`jobId('draft', id)`).
- **Runner (worker).** Load → PRE-13 suppression and country re-check (fail: `GENERATION_FAILED`
  with `SUPPRESSED`/`COUNTRY_BLOCKED`, no charge) → L0: render the template, no AI, 0 credits →
  L1: reserve 1 credit (`draft_{recipientId}_{stepId}_{version}`) → `AiActionPipeline` with the
  AIC-ACT-DRAFT gate → lint → store as NEEDS_REVIEW → settle, or release when the draft has blocking
  issues or fails. Transient errors release and retry; the final failure is `GENERATION_FAILED`
  ("Couldn't generate, retry").
- **Sticky sender.** The draft context assigns the recipient's mailbox on first generation through
  the P3.2 capacity rotation, so the signature matches the sender that will send it.
- **Out of credits (CAM-04 AC4).** A failed reservation sets `campaigns.generation_paused_reason =
  OUT_OF_CREDITS` (a separate flag: the status machine has no DRAFT → PAUSED edge), pauses an
  Active campaign (`PAUSE` with `OUT_OF_CREDITS`), keeps the draft pending and emails the Owner once
  per pause (`campaign.drafts_out_of_credits`). `draft-generation-resume` clears the flag, resumes a
  campaign paused for credits and re-enqueues when credits are back. `draft-generation-stuck`
  re-drives drafts pending for 15 min and fails them after 2 h.
- **Refusals.** `generate` returns 402 `CREDITS_INSUFFICIENT` with none available, 422
  `TEMPLATE_MISSING` for an L0 campaign without templates and 422 `NOTHING_TO_GENERATE`.

### 2. Prompt and lint (CAM-05, 15 §AIC-OUT)
`draft.generate` v1 (standard tier, 6,000/700 tokens, `billedByCaller`, `untrustedInput`). The lead
gets the §6 allowlist only (no email, phone or LinkedIn); researched facts are aliased `f1…`,
proof points `pp1…`, wrapped as untrusted and placed last. Output: `{subject, body, factIds,
offeringIds, proofPointIds}`, plain text.

The lint is one pure function (`prompts/draft-generate/lint.ts`) used by the pipeline, by human
edits and by L0 templates:

| Severity | Codes |
|---|---|
| BLOCK | `SUBJECT_EMPTY`, `BODY_EMPTY`, `SUBJECT_TOO_LONG` (> 60), `BODY_TOO_LONG` (> 150 words), `PLACEHOLDER`, `LINK_NOT_ALLOWED` (profile domain, booking URL, cited fact URLs only), `CONTACT_DATA` (not the sender's), `UNSUPPORTED_CLAIM` (numbers, %, prices, awards, "customers like X", guarantees not in proof points, offerings or a cited fact), `BANNED_PHRASE` (brand-voice avoid list) |
| WARN | `SPAM_PHRASE`, `MISSING_SIGNATURE`, `NO_PERSONALISATION`, `HTML_REMOVED`, `FOOTER_TEXT` (an unsubscribe footer written into the body; the real one is added at send) |

Language (OUT-11) is not checked in the MVP. Missing footer data is workspace-level: draft approval
returns 422 `FOOTER_INCOMPLETE` and it is a launch check.

**Keepable blocks.** Schema errors, invented ids (OUT-03) and injection echo or another prospect's
name (OUT-12) are not keepable: after one repair the run fails. Lint-class BLOCKs are marked
`keepable` on the `CheckResult`; after one repair (ADR-0045 hook) the pipeline returns the output
with its blocks (`keptBlocks`) and the draft is stored with `has_blocking_issues` (decision 2). The
AIC-ACT-DRAFT gate stores NEEDS_REVIEW only; nothing an AI writes is ever approved by itself.

### 3. Review (APR-01)
- Routes: list (filters: status, step, tier, issues; keyset), detail (facts used with source URLs),
  `PATCH` edit with `If-Match` (re-linted; `approve: true` saves the edit as the approved version,
  APR-01 AC3), approve (`If-Match`), bulk approve (≤ 500 → `{approved, skipped[]}`; drafts with
  blocking issues are skipped), regenerate (`Idempotency-Key`, optional instruction ≤ 500 chars,
  1 credit; L0 re-renders for free; the old draft becomes SUPERSEDED) and reject (decision 3; in
  Pending approval or Scheduled the campaign returns to Draft through `CONFIG_CHANGED`).
- Approving with warnings acknowledges them (audited). Every action is audited with ids only.
- **Who approves.** Owners and Admins approve any draft; Members only in campaigns they created
  (`created_by_user_id`), otherwise 403 `NOT_CAMPAIGN_OWNER`. There is no assignment concept yet.

### 4. Launch checks (APR-03, ARCHITECTURE §7.6)
Pure `evaluateLaunchChecks`, each check `{id, status PASS|FAIL|WARN, blocking, detail, fix}`:
`PHYSICAL_ADDRESS`, `PRIVACY_NOTICE`, `WORKSPACE_STANDING` (not restricted or suspended, past-due
grace not over), `LEADS`, `SEQUENCE`, `TEMPLATES` (L0), `SENDERS`, `HEALTHY_MAILBOX` (≥ 1 connected
sender), `DNS_AUTH` (SPF, DKIM, DMARC pass on custom sending domains; consumer domains pass,
ADR-0053; DMARC `p=none` passes with an advisory), `STEP1_DRAFTS` (approved first emails ≥ the first
day's volume = min(pending enrollments, combined daily capacity, campaign cap)), `CREDITS` (enough
for one follow-up draft per first-day lead; WARN when not for all), `ACTIVE_CAMPAIGN_LIMIT` (plan
limit on Active + Scheduled, under an advisory lock). They run on `GET launch-checks`, submit,
approve and launch; a failure is 422 `LAUNCH_CHECKS_FAILED` with `checks[]`. `fix` names a target
the web maps to a route (settings, billing, channels, a wizard step, the review queue).

### 5. Launch approval (APR-04, ADR-0017)
- `POST campaigns/:id/launch` needs `campaigns.launch`, which a Member has only when
  `launchRequiresApproval` is off. An Owner or Admin who launches is recorded as the approver.
- `submit-for-approval` creates the PENDING `campaign_approvals` row with the check snapshot and the
  **config hash** (sha256 over the live enrollment ids, the ordered steps with intent, delay, thread
  mode, instructions and templates, and the senders with their weights), then DRAFT →
  PENDING_APPROVAL.
- `campaign-approvals/:id/approve|reject` need `campaigns.approve_launch`. Self-approval is refused
  (403 `SELF_APPROVAL`, TM-02). Approve recomputes the hash (a mismatch cancels the request and
  returns the campaign to Draft: 409 `APPROVAL_STALE`), re-runs the checks, then moves the campaign
  to SCHEDULED (`start_at` in the future) or ACTIVE and sets `approved_*`. Reject needs a comment
  (1–1,000 chars) and returns it to Draft, where the wizard shows the comment.
- Notifications through `NotificationDispatcher` (ids only, state re-checked at send time):
  `campaign.launch_requested` to Owners and Admins other than the requester,
  `campaign.launch_decided` to the requester. In-app: the Launch requests page
  (`/campaigns/approvals`), a sidebar count and the Overview "Needs attention" link. The
  notification bell stays NOT-01 (Phase 4).

### 6. Schema (expand only, `20261211100000_copywriter_approval`)
`draft_status` gains `GENERATION_FAILED`; new enum `draft_origin (AI, TEMPLATE)`;
`message_drafts` gains `origin`, `has_blocking_issues`, `instructions`, `credit_reservation_id`,
`failure_code`, `edited_at`; `lint_warnings` keeps its name and holds every issue
`[{code, severity, message, excerpt?}]`; `campaigns` gains `generation_paused_reason` and
`generation_paused_at`. L0 templates use the existing `campaign_steps.subject_template` and
`body_template`. No ownership or scope change (campaigns owns both tables).

## Consequences
- A campaign can be launched or approved and becomes Active or Scheduled, but no email is sent until
  the P3.4 scheduler and `SendPolicy` run.
- A blocked draft costs nothing and waits for a human edit; this is visible in the summary counts
  and the review queue's "Needs fixing" filter.
- The golden set `test/ai-evals/draft.generate/cases.jsonl` (30 cases: 20 fixture businesses,
  6 injected facts, 4 banned-phrase voices) gates prompt changes.

## Alternatives considered
- **Discard drafts that fail a blocking check** (05 §8 as written): rejected by owner decision 2;
  a near-miss draft is cheaper to fix than to regenerate.
- **Reject = regenerate:** rejected by owner decision 3; Regenerate is its own action.
- **A DRAFT → PAUSED edge for out-of-credits:** rejected; a Draft was never running, so a separate
  generation flag is clearer and keeps the §7.6 machine intact.
