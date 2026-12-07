# ADR-0057: Campaign model: state machines, enrollment rules, sequence defaults, rotation

- **Status:** Accepted · **Date:** 2026-12-07
- **Implements:** PRD CAM-01 (wizard), CAM-02 (enrollment), CAM-03 (sequence), CAM-06 (schedule),
  CAM-07 (senders and rotation); roadmap P3.2.
- **Amends:** ARCHITECTURE §7.5 and §7.6 (the transitions they leave out), the ARCHITECTURE API
  catalog (Campaigns row), PRD CAM-01 (the saved-filter source is deferred) and SECURITY §3.2 (a
  Member picks only their own mailboxes). No schema change: the ADR-0033 tables are used as they are.
- **Owner decisions (2026-12-07):**
  1. **A draft reserves its leads.** The partial unique index `campaign_recipients_one_live_key`
     (one PENDING, ACTIVE or PAUSED row per contact) stays as designed. A lead waiting in any draft
     is skipped elsewhere as "In another campaign".
  2. **Email steps only.** Manual LinkedIn task steps arrive with CAM-09 and a task list.
  3. **Members pick only their own mailboxes** (`inbox_connections.owner_user_id`). Owners and
     Admins (`mailboxes.manage_all`) pick any connected mailbox.

## Context
P3.2 lets a user build a complete Draft campaign (basics, leads, senders, schedule, sequence) that
is ready for AI drafts and approval (P3.3) and sending (P3.4). Nothing sends in this phase. The docs
describe the lifecycle diagrams, the tables and the PRD acceptance criteria, but leave several
choices open; this ADR records them.

## Decision

### 1. Module and routes
A new core module `modules/campaigns` (the owner `MODEL_OWNERS` already named) holds the campaign,
step, mailbox, approval and recipient writes. The list and detail reads stay in `outreach`
(ADR-0035). Routes, all under `/workspaces/:workspaceId/campaigns`, every write behind
`campaigns.edit` (Owner, Admin, Member; Read-only gets 403):

| Route | Notes |
|---|---|
| `POST /` | `Idempotency-Key`; returns the setup and an `ETag` |
| `GET /:id/setup` | Everything the wizard edits, with an `ETag` |
| `PATCH /:id` | `If-Match`; name, basics, autonomy, schedule, catch-all, the sender set |
| `POST /:id/archive` | `If-Match`; Draft or Completed only |
| `PUT /:id/steps` | `If-Match` on the campaign; the whole sequence in order |
| `GET /:id/enrollments` | Keyset on `enrolled_at`, newest first |
| `POST /:id/enrollments/preview` | Counts by skip reason, writes nothing |
| `POST /:id/enrollments` | `Idempotency-Key`; batches of 500 per transaction |
| `POST /:id/enrollments/remove` | PENDING rows never sent |

Routes say *enrollments*; the table stays `campaign_recipients` (ADR-0033). Errors use existing codes
with `reason` (and `campaignStatus`) in the problem extensions: `CAMPAIGN_NOT_EDITABLE` (409),
`CAMPAIGN_NOT_ARCHIVABLE` (409), `HAS_ENROLLMENTS` (409, a different ICP lineage while leads are
enrolled), `STEP_HAS_MESSAGES` (409), `MAILBOX_NOT_ALLOWED` (422) and `AUTONOMY_NOT_IN_PLAN` (422).

### 2. Campaign state machine (`domain/campaign-state-machine.ts`)
The §7.6 diagram plus the transitions it leaves out:
- `SCHEDULED → DRAFT` when leads, the sequence or the senders change after approval (APR-04 AC3,
  ADR-0017) or the user unschedules.
- `PAUSED → COMPLETED` (the user ends a paused campaign).
- Events: `SUBMIT`, `APPROVE{startNow}`, `REJECT`, `CONFIG_CHANGED`, `UNSCHEDULE`,
  `LAUNCH{startNow}`, `START_REACHED`, `PAUSE`, `RESUME`, `COMPLETE`, `ARCHIVE`. An illegal pair is
  `ILLEGAL_STATE_TRANSITION`.

`editableIn(status)` decides what may change:

| Status | Name, schedule, autonomy | Basics (profile, ICP, offering) | Sequence, senders | Add leads | Remove leads |
|---|---|---|---|---|---|
| DRAFT | yes | yes | yes | yes | yes |
| PENDING_APPROVAL, SCHEDULED | yes | no | yes, returns to Draft | yes, returns to Draft | yes, returns to Draft |
| ACTIVE, PAUSED | yes | no | no | yes (CAM-02 AC3) | no (stop arrives in P3.4) |
| COMPLETED, ARCHIVED | no | no | no | no | no |

A return to Draft cancels the pending `campaign_approvals` row, clears `approved_at` and
`approved_by_user_id` and writes `campaign.returned_to_draft`. Every write bumps `row_version` with a
guarded update (412 when stale) and is audited (`campaign.created`, `campaign.updated` with field
names only, `campaign.sequence_updated`, `campaign.leads_enrolled`, `campaign.leads_removed`,
`campaign.archived`). Archiving a Draft stops its PENDING rows (`stop_reason = campaign_archived`),
which frees those leads for other campaigns.

### 3. Enrollment state machine (`domain/enrollment-state-machine.ts`)
The §7.5 diagram plus: `PAUSED → REPLIED | BOUNCED | UNSUBSCRIBED | STOPPED` and
`PENDING → UNSUBSCRIBED | STOPPED`. Events: `ACTIVATE`, `STEP_SENT{last}`, `PAUSE`, `RESUME`, `REPLY`,
`HARD_BOUNCE`, `UNSUBSCRIBE`, `MEETING_BOOKED`, `STOP`. Removing a lead from a campaign that has not
contacted it deletes the PENDING row; after launch it is `STOP` (P3.4/P3.5). P3.2 only creates and
removes rows; the rest is unit-tested for P3.4.

### 4. Enrollment rules (`domain/enrollment-rules.ts`)
`enrollmentSkipReason` is pure; the first failing rule is the reason reported:
1. `ALREADY_ENROLLED`: a row in this campaign (any status)
2. `CONTACT_UNAVAILABLE`: deleted or `DO_NOT_CONTACT`
3. `COMPANY_EXCLUDED`: company `EXCLUDED` or `DO_NOT_CONTACT`
4. `SUPPRESSED`: address or company domain, through `SuppressionChecker`
5. `NO_EMAIL`: none, or `NOT_FOUND`
6. `NOT_VERIFIED`: `UNVERIFIED`, or a verification still pending
7. `EMAIL_NOT_VALID`: anything but `VALID`; `CATCH_ALL` passes only when the campaign allows it
8. `DISQUALIFIED`: the lead's stage
9. `COUNTRY_BLOCKED` and 10. `COUNTRY_NEEDS_ATTESTATION`: `evaluateCountryPolicy` with the
   workspace policy (ADR-0051)
11. `NO_LEAD`: no lead for the ICP lineage and none can be created (no active version)
12. `IN_ANOTHER_CAMPAIGN`: live in another campaign (owner decision 1)

Skipped contacts get no row; the preview and the result count them by reason (CAM-02 AC2). Races are
settled by `createMany(skipDuplicates)` on the unique indexes; anything the insert drops counts as
`IN_ANOTHER_CAMPAIGN`. The 60-day re-verification and the 10% catch-all cap stay at send time (P3.4).

**Which lead.** A recipient uses the contact's lead for the campaign ICP's lineage
(`icps.lineage_id`), preferring the campaign's ICP version. Without one, a lead is created for the
lineage's active version through `createLeadsForIcp`, the prospecting export "Add to list" also uses
(leads are prospecting's table). Lead stages move to `ENROLLED` at activation (P3.4), not here.

**Sources.** A lead list; the campaign ICP's leads by tier (A, B, C, not scored); or picked contact
ids (records "Enroll", at most 500). One request considers at most 10,000 contacts
(`MAX_ENROLLMENT_SOURCE`, reported as `truncated`). PRD CAM-01's "saved filter" source has no
feature behind it yet and is deferred.

### 5. Sequence (`domain/sequence.ts`)
- The proposal is deterministic in P3.2 (AI-written steps are P3.3): Intro (day 0, new thread),
  Follow-up (+3), Value add (+4), Break-up (+5), replies in the same thread, business days.
- Validation (contract and domain): 1 to 6 steps (CAM-03 AC1), the first step waits 0 days and
  starts a new thread, email steps only, waits 0 to 30 days, instructions up to 1,000 characters.
- Delays count from the previous step. Business days are Monday to Friday in the recipient's time
  zone, without holidays. `addDays` and `sequenceTimeline` power the "day 0, day 3, …" preview.
- The whole sequence is replaced in one transaction under the campaign's `If-Match`. Kept steps keep
  their ids (drafts and stats stay attached); a removed step that already sent is refused; removed
  steps' drafts are deleted.

### 6. Schedule (`domain/schedule.ts`)
`send_window` reuses `SendWindowSchema` and starts as the workspace's `defaultSendWindow`.
`RECIPIENT` mode (the default) keeps an optional fallback time zone (the workspace's when empty);
`FIXED` mode requires one. An optional start time (in the future) and daily cap (≥ 1). The
catch-all opt-in lives here (CAM-02 AC1).

### 7. Senders and rotation (`domain/rotation.ts`)
The campaign stores its mailboxes with a weight from 1 to 10. `distributeByCapacity` shares leads in
proportion to weight × capacity left today (smooth weighted round robin) and keeps each lead with
its sender. Senders are assigned at activation in P3.4, so P3.2 builds and tests the function
without calling it. The wizard shows the combined daily capacity: the sum of each connected
mailbox's `effectiveDailyLimit` (ramp-up included), capped by the campaign's daily cap. A mailbox
that is deleted, of another workspace, or (for a Member) not their own is refused
(`MAILBOX_NOT_ALLOWED`); one already on the campaign may stay when a Member edits.

### 8. Autonomy
Only the plan's levels (`plans.ts`: L0 and L1 at launch), default L1. Limits on active campaigns
are checked at launch (P3.4).

### 9. Web
`/campaigns/new` (basics; the first save creates the Draft) and `/campaigns/:id/edit` (six steps:
Basics, Leads, Senders, Schedule, Sequence, Review). Fields autosave after 800 ms with `If-Match`;
the sequence saves with an explicit "Save sequence". A 412 shows a reload prompt. "New campaign"
(list, empty state, sidebar), "Edit" (detail), "New sequence" and "Edit steps" (sequences) and the
three records "Enroll" buttons (an "Add to campaign" dialog with the preview counts) replace their
ComingSoon placeholders. Launch, Submit for approval, Pause and Generate drafts stay ComingSoon.
Archived campaigns leave the sidebar (the project navigation) and stay in "All campaigns", where the
status filter finds them.

## Consequences
- A lead reserved by a forgotten draft is unavailable until the draft is archived or the lead is
  removed. The skip reason makes this visible; archiving frees the leads.
- The campaign module reads `workspaces.default_timezone` through the base client by id (a read
  model; `workspaces` is not tenant-scoped).
- P3.3 adds drafts and approval on top of `editableIn` and `returnToDraftOnConfigChange`; P3.4 calls
  `enrollmentTransition` and `distributeByCapacity` at activation.

## Alternatives considered
- **Only live campaigns reserve leads.** Rejected by the owner: two drafts could plan to email the
  same person, and the index would need a status change at launch.
- **Per-step PATCH routes.** Rejected: reordering would need several requests with intermediate
  states that break the step-order unique key; one `PUT` is atomic.
