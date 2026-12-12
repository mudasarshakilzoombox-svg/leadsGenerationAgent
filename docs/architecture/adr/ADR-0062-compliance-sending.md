# ADR-0062: Compliance part 2: unsubscribe, bounces, campaign controls, kill switches and standing

- **Status:** Accepted · **Date:** 2026-12-11
- **Implements:** PRD SND-05 (unsubscribe, one-click and link), SND-06 (bounce processing and the
  campaign auto-pause), SND-07 (pause, resume, stop leads), SA-02 (the effects of account standing),
  SA-03 (kill switches); 07-email-infrastructure §4 (SP-01, SP-02), §5 (unsubscribe), §7 (bounces).
- **Amends:** ADR-0060 (the `campaign-email-limit-resume` reconciler becomes
  `campaign-auto-pause-resume`; SP-01 pauses the campaign instead of holding; SP-02 reads real switches);
  ADR-0057 (never-contacted leads can be removed from Active and Paused campaigns without a return to
  Draft); ADR-0059 (`UNSUBSCRIBED` and `COMPLAINT` suppressions are protected); ARCHITECTURE §3 (the
  `admin` module); DATABASE_DESIGN (`kill_switches`, one partial index); 06 §9 (two reconcilers).
- **Owner decisions (2026-12-11):**
  1. **Footer link: a confirmation page with one button.** The `POST` applies the unsubscribe at once.
     The mailbox provider's header button stays true one-click (RFC 8058). `GET` never changes state,
     so link scanners and previews can't unsubscribe anyone.
  2. **Admin access: the worker CLI.** Kill switches and standing are set with worker CLI commands on
     the server (SSH, audited, a reason required). The HTTP admin endpoints exist but, like Bull Board,
     are denied in staging and production until Super Admin MFA (P6.1).
  3. **RESTRICTED:** no launch and no resume, and each mailbox sends at most half its effective daily
     limit (at least 1).
  4. **Bounce auto-pause:** hard bounces above 3% of the campaign's last (up to) 100 sends, judged
     from 20 sends; or 4 or more hard bounces among them at any volume.

## Context
P3.4 built the send path but left real sending off (`OUTREACH_SENDING=off` in real mode) until every
way to stop sending exists: the footer and header unsubscribe pointed at a page that didn't exist,
hard bounces didn't mark the contact or pause anything, Pause and Resume were `ComingSoon`, SP-02's
switches were hard-coded `false`, and nothing wrote account standing. P3.5 builds those, each
enforced at send time inside the claim transaction.

## Decision

### 1. Unsubscribe (SND-05)
- **`/u/:token`** is served by the API (`UnsubscribeController`, `@Public()`), outside the `/api/v1`
  prefix, on the links host and on the app host (nginx already routes `/u/`; dev rewrites it from the
  web port). It is CSRF-exempt (`origin-check.middleware.ts`), as one-click POSTs carry no cookie,
  Origin or `X-Requested-With`.
  - `GET`: a valid token renders a minimal page (sender company name, never the address) with a
    `<form method="post">` and one button. An invalid token gets a 400 page that says to reply
    "unsubscribe". No state changes.
  - `POST`: a body of `List-Unsubscribe=One-Click` (or a multipart body, as some clients send) is
    `ONE_CLICK`; anything else is `LINK`. A valid token always gets the 200 confirmation, even when
    already unsubscribed or when the contact was erased.
  - Headers: CSP `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors
    'none'; base-uri 'none'`, `Cache-Control: no-store`, `X-Robots-Tag: noindex`, `Referrer-Policy:
    no-referrer`, `nosniff`. No scripts.
  - The token never reaches a log: `stripQuery` (`@lga/shared`) masks `/u/{token}` → `/u/[token]`
    in API logs, and the nginx access log uses `$log_path` (a `map` on `/u/`).
- **`UnsubscribeService`** (compliance) verifies the token with `UnsubscribeTokens` (never expires,
  ADR-0024), then in one system transaction: locks the contact row (`FOR UPDATE`; a missing contact
  ends here), `SuppressionWriter.protect(UNSUBSCRIBED)`, one `unsubscribes` row per workspace, contact
  and campaign (idempotent; `token_key_id` from the token), the opt-out participants, and the audit
  row `contact.unsubscribed` (ids and method only, actor `SYSTEM`).
- **Opt-out participants** (`OPT_OUT_PARTICIPANTS`, assembled in `ComplianceModule` like
  `ERASURE_PARTICIPANTS`): campaigns (`CampaignsOptOut`: every live enrollment of the contact gets
  the `UNSUBSCRIBE` event, live drafts are superseded, slots without a `SENDING` message released)
  and email-engine (`EmailEventsOptOut`: a `message_events` `UNSUBSCRIBED` row, dedupe
  `unsub_{ws}_{contact}_{campaign|none}`).
- **Suppression strength** (`compliance/domain/dsar.ts`): `UNSUBSCRIBED`, `COMPLAINT` and
  `OBJECTION` are 1, `ERASURE_REQUEST` is 2. `protect` upgrades a weaker row (MANUAL, HARD_BOUNCE,
  INVALID_ADDRESS) and never downgrades. Protected rows can't be removed (409).

### 2. Bounces (SND-06)
- **`BounceProcessor`** (email-engine) is the single path for the synchronous SMTP 5.x.x result
  (from `OutboundSender.finish`) and the DSN hook `recordDsnBounce(...)` that inbox sync (P3.6)
  calls. The DSN is matched by `rfc_message_id` and recipient; a heuristic match (a MAILER-DAEMON
  text body) is at most a soft bounce and never suppresses (07 §7). DSN MIME parsing and its corpus
  stay with inbox sync in P3.6.
- Pure `classifyDsnStatus(status, action)` (`email-engine/domain/bounce.ts`): `5.x.x` HARD, `4.x.x`
  SOFT, `delayed`/`relayed`/`delivered` IGNORE.
- **Hard:** `BOUNCED` event (dedupe `bounce_{messageId}_{dsnId|sync}`), suppression `HARD_BOUNCE`,
  contact `email_status = INVALID` through `EmailStatusWriter.markBounced` (verification owns the
  column), enrollment `BOUNCED`, then the campaign threshold check.
- **Soft (DSN only; a synchronous 4xx already retries as `TRANSIENT`):** the first soft bounce for a
  recipient and step marks the message `FAILED` (`SOFT_BOUNCED`), which frees
  `messages_exactly_once_key`, and the source schedules the step once more 24 h later. A second soft
  bounce for the same step stops the lead (`soft_bounce_failed`).
- **Campaign threshold:** pure `bounceThresholdExceeded({sends, hardBounces})`
  (`campaigns/domain/bounce-threshold.ts`, owner decision 4) over the campaign's last 100 outbound
  attempts (index `messages_outbound_recipient_idx`). When exceeded, in the same transaction: the
  campaign is `PAUSED` with `BOUNCE_THRESHOLD`, and an audit `campaign.auto_paused`. After commit, the
  `campaign.auto_paused` email goes to the Owner, Admins and the creator, re-checked at send time
  (skipped unless still paused for a system reason). It never resumes by itself.

### 3. Campaign controls (SND-07)
- `POST .../campaigns/:id/pause` (`campaigns.edit`, If-Match): `ACTIVE` → `PAUSED` (`MANUAL`),
  scheduled slots released. A send job already queued finds the campaign not Active in its claim
  (SP-03) and does nothing, so no new send starts after the pause.
- `GET .../campaigns/:id/resume-checks` and `POST .../campaigns/:id/resume` (`campaigns.edit`, verified
  email, If-Match): the resume checks (`evaluateResumeChecks` in `launch-checks.ts`: footer, standing,
  a healthy sender with passing DNS, a free active-campaign slot) return 422 `LAUNCH_CHECKS_FAILED` with fix
  targets. A `BOUNCE_THRESHOLD` pause needs `campaigns.approve_launch` (Owner, Admin). No new
  approval: nothing approved can change while Paused (`editableIn(PAUSED).config` is false).
- Members pause and resume only the campaigns they created; Owners and Admins control all.
- `POST .../campaigns/:id/enrollments/stop` (`campaigns.edit`, at most 500 ids): live leads →
  `STOPPED` (`manual_stop`), drafts superseded, slots released; returns `{updated, skipped}`.
- `enrollments/remove` now also works in `ACTIVE` and `PAUSED` (`editableIn(...).removeLeads`), for
  live leads with no message and no scheduled slot, without sending the campaign back to Draft.
- **`campaign-auto-pause-resume`** (replaces `campaign-email-limit-resume`) resumes only
  `EMAIL_LIMIT_REACHED` (when the allowance has room) and `WORKSPACE_SUSPENDED` (when standing is no
  longer SUSPENDED), with an audit `campaign.auto_resumed`. Never `BOUNCE_THRESHOLD` or `MANUAL`.

### 4. Kill switches (SA-03)
- Table **`kill_switches`** (owned by the new `admin` module; platform-scoped in `MODEL_SCOPES`):
  `scope` (`SENDING_GLOBAL | SENDING_WORKSPACE | SENDING_MAILBOX | AI_GLOBAL | AI_WORKSPACE | AI_TASK |
  PROVIDER`), `workspace_id?` (FK, cascade), `target?` (mailbox id, task key or provider key),
  `reason`, `set_by_user_id`, `set_at`, `cleared_at`, `cleared_by_user_id`. Active while
  `cleared_at IS NULL`; a partial unique index allows one active switch per scope, workspace and
  target. Rows are never deleted, so the history stays.
- **Reader `KillSwitches`** (`platform/kill-switches`): a 5 s in-process cache with `invalidate()`;
  the send claim reads fresh. `OUTREACH_SENDING=off` counts as the global sending switch.
- **Enforcement:**
  - SP-02 in the claim: global, workspace and mailbox switches; a block holds the send 15 min
    (`SP-02:KILL_SWITCH:{GLOBAL|WORKSPACE|MAILBOX}`).
  - The scheduler tick skips everything while the global switch is on and holds a workspace's or a
    mailbox's leads while theirs is.
  - AI: `AiActionPipeline.checkKillSwitch` asks `KillSwitches.aiBlocked(workspaceId, task)`:
    global, task and workspace switches, and SUSPENDED workspaces except `reply.classify` (15 §AIC).
  - Providers: `ProviderCaller` fails with `ProviderError('DISABLED')` (handled like an open circuit)
    while a `PROVIDER` switch names the provider.
- **Writes:** `KillSwitchAdmin.set/clear/list` (reason 3 to 500 characters, shape checked per scope,
  the workspace and mailbox must exist; set is idempotent) with audit `killswitch.set|cleared`. Worker
  CLI: `admin:kill-switch set|clear|list` and `admin:standing` (`--actor <super admin email>`).
  API: `GET/POST /api/v1/admin/kill-switches`, `DELETE /api/v1/admin/kill-switches/:id`,
  `PATCH /api/v1/admin/workspaces/:id/standing` behind `PlatformAdminGuard` (Super Admin, allow-listed
  IP, denied in staging and production until MFA; recent auth on writes; anything else is a 404).

### 5. Account standing (SA-02)
- **`WorkspaceStandingWriter`** (workspaces module, owner of the table) writes `sending_standing`,
  the reason and the audit `workspace.standing_changed` `{from, to}`. **`StandingAdmin`** (admin
  module) calls it, emails the Owner `workspace.standing_changed` on a change, and on SUSPENDED calls
  `CampaignSuspension.pauseActive` (campaigns): every Active campaign → `PAUSED`
  (`WORKSPACE_SUSPENDED`), slots released, audit `campaign.auto_paused`.
- **Effects:**
  - SUSPENDED: SP-01 blocks and pauses the campaign (`WORKSPACE_SUSPENDED`) instead of holding; the
    tick pauses campaigns it meets; `CreditsService.reserve` refuses (`SPENDING_BLOCKED`); AI is
    blocked except `reply.classify`. Reply sync, classification, unsubscribes and bounces are never
    blocked.
  - RESTRICTED: launch and resume checks fail (`WORKSPACE_STANDING`); `standingDailyCap` halves every
    mailbox cap in the scheduler and in SP-10.
  - WARNING: a banner only.
- **Auto-flag** (`workspace-standing-flag`, daily on `maintenance`, a 24 h Valkey gate): over 7 days
  with at least 50 sends, hard bounces / sends > 5% or unsubscribes / sends > 1% move GOOD →
  WARNING (never anything else, never back), skip a workspace whose standing a person changed in the
  last 7 days, email the Owner (`workspace.standing_changed`) and Super Admins
  (`admin.workspace_flagged`).

### 6. Web
- Campaign page: Pause (confirmation) and Resume with If-Match (412 → reload), the paused-reason
  banner with guidance (`CAMPAIGN_PAUSE_REASON_TEXT`), refused resume checks with fix links, and a
  Leads card with status, the stop or hold reason, multi-select Stop and Remove (cards on mobile).
- Campaign list: the pause reason under Paused.
- Shell: `SendingStandingBanner` for WARNING, RESTRICTED, SUSPENDED (with the reason) and a workspace
  sending switch (`membership.workspace.sendingPaused`).

## Consequences
- Real sending can be switched on (`OUTREACH_SENDING=on`) after the owner's one-click check on staging
  with a public links domain (`infra/runbooks/kill-switches.md`).
- Super Admin actions happen over SSH until P6.1 adds MFA and the admin console.
- Bounces arrive only synchronously (SMTP 5xx) until P3.6 parses DSNs from inbox sync.
- Removing a never-contacted lead from a running campaign is no longer a configuration change.

## Alternatives considered
- **Applying the unsubscribe on the footer link's GET:** rejected; mail scanners would unsubscribe
  people (owner decision 1).
- **Kill switches only in env or Valkey:** rejected; PostgreSQL is the source of truth (rule 5) and
  every change needs an audit row and a reason.
- **An HTTP admin console now:** deferred to P6.1; a Super Admin endpoint without MFA is a larger risk
  than SSH plus the CLI.
