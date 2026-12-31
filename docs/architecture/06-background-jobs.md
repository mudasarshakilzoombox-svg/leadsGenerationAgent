# 06. Background Job Architecture

> Status: Draft for review · Related: [ADR-0005](adr/ADR-0005-postgres-source-of-truth.md), [ADR-0023](adr/ADR-0023-exactly-once-sending.md), ARCHITECTURE.md §10

## 1. Topology

- **BullMQ 5 on Valkey 8** (`maxmemory-policy noeviction`, AOF `everysec`, `requirepass` + ACL user `lga`).
- Key prefix `lga:{APP_ENV}` (production and staging stacks share nothing, because staging runs its own Valkey container).
- Producers live in api and worker. **Consumers live only in worker.**
- Connections: workers use `maxRetriesPerRequest: null` (BullMQ requirement). Producers use a separate connection with `enableOfflineQueue: false`, so the API fails fast if Valkey is down, and reconcilers re-enqueue later.

## 2. Queues

| Queue | Jobs | Concurrency | Default retry policy | Per-workspace cap |
|-------|------|-------------|----------------------|-------------------|
| `website` | `website.crawl`, `website.extract` | 2 | `standard` | 1 |
| `ai` | `icp.generate`, `draft.generate`, `reply.suggest`, `research.extract`, `ai.batch-poll` | 6 | `ai` | 2 |
| `discovery` | `discovery.run`, `import.process`, `campaign.lead-run` (ADR-0064) (as implemented: 4 attempts from 15 s; resumes from `rows_processed`; reconcilers `import-stuck` and `import-files-purge`, ADR-0048) | 2 | `provider` | 1 |
| `enrichment` | `enrich.contact`, `enrich.company`, `research.company` (as implemented: concurrency 2, one job per workspace per kind; `research.company` runs `research.extract` inline through `AiActionPipeline`, ADR-0050) | 4 | `provider` | 2 |
| `verification` | `verify.email`, `verify.batch`, `verify.batch-poll` (as implemented: `verify.batch` only, single checks, concurrency 2, one job per workspace; `verify.email` and `verify.batch-poll` deferred, ADR-0050) | 4 | `provider` | 2 |
| `scoring` | `score.lead`, `score.rescore-icp` (as implemented: `score.lead` only, concurrency 2, one job per workspace through the Fairness lease; it drains leads with a `score_requested_at` marker or inputs newer than `scored_at`; a rescore only marks leads pending; reconciler `scoring-pending`, ADR-0052) | 4 | `standard` | 2 |
| `campaign-scheduler` | `campaign.schedule-tick`, `campaign.activate` (as implemented: the tick only; activation is a step of the tick, ADR-0060) | 1 | `none` (repeatable) | — |
| `email-send` | `email.send` (as implemented: 3 attempts, exponential from 60 s, covering failures before the provider call only; no Fairness lease, the tick's per-workspace cap bounds bursts, ADR-0060) | 4 | `send` | 2 |
| `inbox` | `inbox.sync-dispatch`, `inbox.sync`, `inbox.process-message`, `reply.classify` (as built in P3.6: `inbox.sync-dispatch` and `inbox.sync` only, concurrency 4; `inbox.process-message` is folded into `inbox.sync`, which processes each message in its own transaction; read-failure backoff is kept in PostgreSQL (`inbox_connections.sync_retry_at`: 3 min, doubling, capped at 60 min); `reply.classify` is Phase 4, ADR-0063) | 4 | `standard` | 2 |
| `meetings` | `meeting.suggest-slots`, `meeting.sync` | 2 | `provider` | 1 |
| `analytics` | `analytics.rollup` (as built in P5.1, ADR-0068: one pass over all workspaces, 1 attempt; a missed pass only costs speed) | 1 | `none` (repeatable) | — |
| `billing` | `billing.period-rollover`, `billing.trial-expiry`, `billing.usage-alerts`, `billing.reconcile` | 1 | `standard` | — |
| `maintenance` | reconcilers, `mailbox.token-refresh` (as implemented in P3.1b: through the `mailbox-token-refresh-due` reconciler, job id per mailbox, expiry and hour, 4 attempts, exponential backoff from 15 s, ADR-0054), `domain.dns-check`, `mailbox.health-check` (as implemented in P3.1a: IDs only, one job per mailbox or domain per day, ADR-0053; OAuth mailboxes too since P3.1b), retention purges, `workspace.purge`, `crypto.reencrypt` | 1 | `standard` | — |
| `webhooks` | `webhook.process` | 2 | `standard` | — |
| `notifications` | `notify.email`, `notify.digest-dispatch`, `notify.digest` (as built in P4.3, ADR-0067: no `notify.in-app` job, the row is written with the event) | 2 | `standard` | — |

Total worker concurrency is about 40, which is fine for I/O-bound Node in 1.5 GB. While the staging stack runs, the production values are multiplied by 0.7 (`WORKER_CONCURRENCY_FACTOR`).

## 3. Job envelope

Every payload follows one Zod-validated envelope (`packages/contracts/jobs.ts`):

```ts
const JobEnvelope = z.object({
  v: z.literal(1),
  workspaceId: z.string().uuid().nullable(),   // null only for platform jobs (system context)
  requestId: z.string(),                       // correlation from the originating request/job
  actorUserId: z.string().uuid().nullable(),
  entity: z.object({ type: z.string(), id: z.string().uuid() }),
  idempotencyKey: z.string().max(200).optional(),
  enqueuedAt: z.string().datetime(),
  args: z.record(z.unknown()).default({}),     // small, non-sensitive parameters only
}).strict();
```

**Never in payloads:** emails, names, message bodies, tokens, API keys or provider responses (AGENTS.md rule 6). Processors load data from PostgreSQL.

## 4. Deterministic job IDs

| Job | `jobId` |
|-----|---------|
| `website.crawl` | `crawl_{analysisRunId}` |
| `discovery.run` | `disc_{discoveryRunId}` |
| `import.process` | `import_{importId}` |
| `verify.email` | `ver_{workspaceId}_{emailHashHex}_{yyyymmdd}` (dedupes the same email within a day). As implemented (ADR-0050): `verify.batch` uses `verify_{workspaceId}_{uuid}` and the enrichment jobs `enrich_{kind}_{workspaceId}_{uuid}`; the payload carries the workspace only, the pending markers in Postgres say what to do, and the 60-day freshness lookup plus one verification job per workspace at a time prevent double charges |
| `draft.generate` | `draft_{enrollmentId}_{stepId}_{draftVersion}` |
| `email.send` | `send_{enrollmentId}_{stepId}`. As implemented (ADR-0060): `send_{recipientId}_{stepId}_{slotMs}`, so a rescheduled send gets a new job while the completed one is retained; duplicates are stopped by the database (ADR-0023) |
| `inbox.sync` | `sync_{mailboxId}_{minuteBucket}` (as built, ADR-0063; the job also takes the Valkey lock `lock:sync:{mailboxId}`, 5 min, so two runs never read one mailbox at once) |
| `reply.classify` | `cls_{messageId}` |
| `webhook.process` | `wh_{webhookEventId}` |
| `billing.*` | none: one pass over all workspaces, safe to repeat (ADR-0069) |

BullMQ ignores an `add` with an existing `jobId` while the job is retained, and DB constraints catch the rest.

> **BullMQ rule (verified in BullMQ 6 source):** custom job ids must not contain `:` and must not be integers, or `Queue.add` throws. Always build ids with `jobId(...parts)` from `@lga/core`, which joins with `_` and validates.

## 5. Processor template

```ts
@Processor('email-send', { concurrency: cfg.concurrency('email-send') })
export class EmailSendProcessor extends LgaProcessor<SendArgs> {
  async handle(env: JobEnvelope, job: Job): Promise<void> {
    // runInJobContext(env) already set RequestContext (workspaceId, requestId) in LgaProcessor.process()
    await this.fairness.acquire('email-send', env.workspaceId!);        // §8, delays the job if over cap
    try {
      const claimed = await this.sends.claim(env.entity.id, env.args.stepId); // CAS status → SENDING
      if (!claimed) return;                                               // already handled: idempotent no-op
      await this.sends.execute(claimed);                                  // SendPolicy → provider → persist
    } finally {
      await this.fairness.release('email-send', env.workspaceId!);
    }
  }
}
```

`LgaProcessor` (base class) adds: envelope parsing, `RequestContext`, structured logs (`jobId`, `queue`, `attempt`), metrics, error classification, and Sentry capture on final failure.

### Error classification

| Error class | Meaning | BullMQ action |
|-------------|---------|---------------|
| `RetryableError` (network, 5xx, timeout, lock timeout) | Transient | Throw, so BullMQ retries with the policy backoff |
| `RateLimitedError(retryAfterMs)` | Provider or fairness limit | `await job.moveToDelayed(now + retryAfterMs, token)` + `throw new DelayedError()` (does not consume an attempt) |
| `NonRetryableError` (validation, 401/403 from provider, credits insufficient, illegal state) | Permanent | `job.discard()` + throw. The entity is set to `FAILED` with an error code |
| Unknown | Bug | Retry per policy. Sentry on final attempt |

### Retry policies

| Policy | Attempts | Backoff |
|--------|---------|---------|
| `standard` | 5 | exponential, base 30 s, jitter |
| `provider` | 6 | exponential, base 60 s, jitter (respects `Retry-After`) |
| `ai` | 4 | exponential, base 20 s + provider fallback inside the call |
| `send` | 3 | fixed 5 min (transient SMTP 4xx). Permanent 5xx is non-retryable |
| `none` | 1 | Repeatable ticks. The next tick covers the work |

Retention: `removeOnComplete: { age: 86400, count: 1000 }`, `removeOnFail: { age: 14 * 86400 }`.

## 6. Pipelines: stage chaining (no Redis-held flows)

Multi-stage work (discovery → enrichment → verification → scoring) is **chained through the DB**, not through BullMQ Flows, so the state survives Valkey loss (ADR-0005):

1. A stage processor finishes an entity, updates its DB status (for example `contacts.email_status = UNVERIFIED`), and enqueues the next stage job after commit.
2. Run-level progress (`discovery_runs.results_*`) is computed by counting entity statuses, not by in-memory counters. *As implemented for discovery (ADR-0047):* counters are stored on the run row with compare-and-set increments per company, because skipped candidates never become entity rows; the run resumes from `companies_processed`.
3. Reconcilers (§9) re-enqueue any entity stuck between stages.

## 7. Scheduler: `campaign.schedule-tick` (every 60 s)

Single-flight: a Valkey lock `lock:schedule-tick` (`SET NX PX 55000`), plus `SKIP LOCKED` in the DB, so even two ticks cannot double-schedule.

```text
now = clock.now()
claim = SELECT e.* FROM campaign_enrollments e JOIN campaigns c ON c.id = e.campaign_id
        WHERE e.status = 'ACTIVE' AND e.next_action_at <= now + 60s AND e.scheduled_send_at IS NULL
          AND c.status = 'ACTIVE'
        ORDER BY e.next_action_at LIMIT 500 FOR UPDATE OF e SKIP LOCKED

group claim by workspace; take at most WORKSPACE_TICK_CAP (default 100) per workspace   -- fairness
for each enrollment e (ordered by next_action_at):
  step = nextStep(e)
  if workspace blocked (standing SUSPENDED/RESTRICTED-cap, status READ_ONLY/PAST_DUE grace over): pause campaign; continue
  if Entitlements.emailsRemaining(ws) <= 0: pause campaign EMAIL_LIMIT_REACHED; continue
  local = toRecipientTime(now, e.contact.timezone ?? countryDefaultTz ?? campaign.timezone)
  if !inWindow(local, campaign.send_window):
      e.next_action_at = nextWindowOpen(local) + jitter(0..20 min); continue
  draft = approvedDraft(e, step)
  if !draft:
      ensureDraftGenerationEnqueued(e, step); e.next_action_at = now + 15 min; continue
  mb = e.mailbox (sticky) ; if mb.status != CONNECTED: try reassign within campaign mailboxes else continue
  cap = effectiveDailyLimit(mb, today)                   -- ramp-up: min(limit, start + inc * daysSinceStart)
  used = countSentOrScheduledToday(mb)                   -- email_messages today + enrollments with scheduled_send_at today
  if used >= cap: e.next_action_at = startOfNextDay(mb.tz) + jitter; continue
  slot = max(now, mb.next_free_slot_at) + randomBetween(min_interval, 2.5 * min_interval)
  if slot beyond today's window end: e.next_action_at = nextWindowOpen(...); continue
  mb.next_free_slot_at = slot
  e.scheduled_send_at = slot
  afterCommit: JobProducer.add('email-send','email.send', env(e, step), { jobId: jobId('send', e.id, step.id), delay: slot - now })
commit
```

The new columns `campaign_enrollments.scheduled_send_at` and `mailboxes.next_free_slot_at` are listed in DATABASE_DESIGN.md §5.4. After the send completes (or is skipped), `scheduled_send_at` is cleared and `next_action_at` is set from the next step's delay (business days honoured).

**As implemented (P3.4, ADR-0060 §4):** `CampaignScheduler.tick` (campaigns module) runs on `campaign-scheduler` through `upsertJobScheduler('campaign-schedule-tick', every 60 s)` and does nothing while `OUTREACH_SENDING` is off. Order: `SCHEDULED` campaigns past `start_at` → `ACTIVE`; `PENDING` recipients get a sticky sender (`distributeByCapacity`) and become `ACTIVE`; due recipients (≤ 500, ≤ 100 per workspace) are handled one transaction each; campaigns without live recipients complete. Differences from the sketch above: workspace blocks are left to SendPolicy (it holds rather than pauses); a missing approved draft holds 15 min without enqueuing generation (step-1 drafts are never automatic; later steps come from `draft-generation-due`); a sender is reassigned only before the first send; caps count UTC days; the slot is `max(now, next_free_slot_at)` and the next free slot `min_interval × [1, 2.5)` later. The pure math is in `campaigns/domain/scheduling.ts`.

**As built (P3.6, ADR-0063):** the tick also resumes out-of-office pauses: `PAUSED` recipients whose `paused_until` has passed, in Active campaigns, move back to `ACTIVE` (`RESUME`) and are due now; send windows and spacing still apply. `paused_until` is set only by the out-of-office rule.

## 8. Per-workspace fairness (noisy-neighbor control)

BullMQ OSS has no per-group concurrency, so fairness uses two mechanisms:
- **Scheduler level:** `WORKSPACE_TICK_CAP` per tick.
- **Processor level:** `Fairness.acquire(queue, workspaceId)` is a Valkey counting semaphore (`sem:{queue}:{workspaceId}`, Lua `INCR` with cap + TTL 10 min as a lease). Over the cap, it throws `RateLimitedError(5–15 s jitter)`, so the job is delayed without using an attempt. Caps are in §2.

## 9. Reconcilers (`maintenance`, every 5 min, system context)

| Reconciler | Finds | Action |
|-----------|-------|--------|
| Stale runs | `analysis_runs`, `discovery_runs`, `imports` in `QUEUED`/`RUNNING` past their timeout | Re-enqueue (same jobId) or mark `FAILED` after 3 reconciles |
| Pipeline gaps | Contacts `UNVERIFIED` older than 30 min with auto-verify on and credits available | Enqueue `verify.email` (as implemented: reconciler `verification-auto` marks them and enqueues `verify.batch`, ADR-0050) |
| Stuck sends | `email_messages.status = SENDING` older than 10 min | `MailboxProvider.findSentByMessageId()`: found → `SENT`. Not found on a provider with reliable Sent copies → `FAILED` and clear `scheduled_send_at` (rescheduled next window). Not found on an SMTP host without Sent copies → `SENT` + `delivery_unconfirmed=true` (**never resend when uncertain**, ADR-0023) |
| Orphan scheduled sends | `scheduled_send_at < now − 15 min` with no `email_messages` row and no BullMQ job | Clear `scheduled_send_at` |
| Draft generation | Enrollments due within 24 h with no draft and no job | Enqueue `draft.generate` |
| Credit reservations | `usage_records.status = RESERVED` older than 1 h | Release |
| Webhooks (`webhook-events-pending`, ADR-0069) | `webhook_events` still `RECEIVED` or `FAILED` after a few minutes | Re-enqueue |
| Inbox sync | Mailboxes `CONNECTED` with `last_synced_at` older than 15 min | Enqueue sync + raise `inbox_sync_lag` alert if repeated |

**As implemented (P3.4, ADR-0060):** `email-send-stuck` (outbound `SENDING` messages untouched for 10 min, 100 per sweep; `OutboundSender.resolveStuck` with the ADR-0023 table; Microsoft and Gmail not found → `SENT` + `delivery_unconfirmed`, owner decision 2026-12-09; a failed lookup waits for the next sweep and is recorded unconfirmed after 24 h), `email-send-orphans` (`scheduled_send_at` older than 15 min with no message in flight: cleared and due now) and `campaign-email-limit-resume` (campaigns paused `EMAIL_LIMIT_REACHED` resume when the allowance has room). `draft-generation-due` writes steps 2 and later only.

**As implemented (P3.5, ADR-0062):** `campaign-auto-pause-resume` replaces `campaign-email-limit-resume`: it resumes campaigns paused for `EMAIL_LIMIT_REACHED` (when the allowance has room) and `WORKSPACE_SUSPENDED` (when standing is no longer SUSPENDED), never `BOUNCE_THRESHOLD` or `MANUAL`, with an audit `campaign.auto_resumed`. `workspace-standing-flag` runs once a day (a 24 h Valkey gate): over 7 days with at least 50 sends, hard bounces above 5% of sends or unsubscribes above 1% move standing GOOD → WARNING, skipping workspaces a person changed in the last 7 days, and email the Owner (`workspace.standing_changed`) and Super Admins (`admin.workspace_flagged`). The scheduler tick skips everything while a global sending kill switch is on.

**As built (P3.6, ADR-0063):** `inbox-sync-lag` (maintenance, every 5 min): `CONNECTED` mailboxes not synced for 15 minutes are logged (`inbox_sync_lag`, mailbox ids and lag seconds) and their `inbox.sync` is enqueued. A message that fails on every attempt holds its mailbox's sync (the cursor stays before it); it shows up here and on the Channels card.

**As built (P4.1, ADR-0065):**
- **`reply.classify`** runs on the `inbox` queue (job id `cls_{messageId}`, 3 attempts). Inbox sync enqueues it after each stored message. One classification per message makes a replay harmless; the last failed attempt stores "Other" for a person to check.
- **`reply-classification-missing`** (maintenance, every 5 min) enqueues inbound messages of the last 7 days that have no classification after 10 minutes, with one extra try per hour.
- **`reply-task-notify`** (maintenance, every 5 min) sends reply emails requested more than 2 minutes ago and not sent.

**As built (P4.2, ADR-0066):**
- **`email.reply`** runs on the `email-send` queue: one job per stored reply, ids only. Retries cover failures before the provider call only.
- **`reply.suggest`** runs on the `ai` queue, one job per suggestion, with one retry after a provider failure. The credit is released whenever no usable text is stored.
- **`reply-send-pending`** (maintenance, every 5 min) enqueues replies still `QUEUED` after 2 minutes without a message. After 24 hours they become "not sent" (`EXPIRED`). A reply whose message is `SENDING` belongs to `email-send-stuck`.
- **`reply-suggestion-stuck`** (maintenance, every 5 min) runs suggestions pending for more than 3 minutes again and gives up after 15 minutes, releasing the credit.

**As built (P3.7, ADR-0064):**
- **`campaign.lead-run`** runs on the `discovery` queue (3 attempts from 15 s). It advances one campaign lead run by one or more stages.
  - Its job id is `leadrun_{id}_{trigger}_{minute}`, where the trigger is `start`, `discovery`, `poll` or `sweep`. Repeats of one trigger within a minute collapse into one job, and one trigger never swallows another.
  - The `discovery_run.finished` listener enqueues it.
  - While PREPARING waits for verification and scoring, the job re-enqueues itself 60 s later.
- **`campaign-lead-runs`** (maintenance, every 5 min) re-enqueues open runs untouched for 5 minutes.
- **`campaign-lead-refill`** (maintenance, every 5 min) starts a refill for Active campaigns with refill on, no open run and fewer waiting leads than 2 days of capacity, budgeted within the monthly cap.
  - It starts at most 20 refills per sweep.
  - It skips an ICP that has a search queued or running.

**As implemented (P2.6, ADR-0050):** queues `verification` (`verify.batch`) and `enrichment` (`enrich.contact`, `enrich.company`, `research.company`), concurrency 2 each, provider retry policy (6 attempts, exponential from 60 s). A job processes one batch of pending contacts or companies for its workspace (pending markers `verification_requested_at`, `email_search_requested_at`, `enrichment_requested_at`, `research_requested_at`) and enqueues the next batch while more are pending. One job per workspace (per kind for enrichment) runs at a time through the Valkey lease; a final failed attempt clears the markers and releases reserved credits. Reconcilers: `verification-auto` (UNVERIFIED contacts with an email older than 30 min, auto-verify on, capped by the balance), `verification-requests-stale` and `enrichment-requests-stale` (re-enqueue after 30 min, clear markers after 6 h), `email-verifications-retention` (12 months) and `research-facts-expired` (facts past `expires_at`).

**As implemented (P1.3, ADR-0042):** `icp.generate` runs on the `ai` queue (job id `icp_<generationId>`, 4 attempts, 20 s backoff); `icp_generations` holds its status. Reconciler `icp-generation-stuck` re-enqueues lost jobs and times out stalled runs (30 min). Confirming a business profile emits `business_profile.confirmed` (in-process event) and the icp module starts an AUTO generation.

**As implemented (P1.1, ADR-0041):** queue `website` (concurrency 2) with `website.crawl` (job id `crawl_<analysisId>`, 5 attempts, 30 s backoff) and `website.extract` (`extract_<analysisId>`, 4 attempts, 20 s backoff). One analysis per workspace runs at a time through a Valkey lease (`platform/jobs/fairness.ts`); a busy workspace delays the job by 5–15 s without using an attempt. Reconcilers: `website-analysis-stuck` (re-enqueue after 2 min queued or 10 min without progress, FAILED `TIMEOUT` after 30 min) and `crawled-page-content-purge` (page text after `content_purge_after`).

**As implemented (P0.4, ADR-0038):**
- **Framework.** A reconciler implements `Reconciler { key, description, run(): {examined, acted} }` (`packages/core/src/platform/jobs/reconciler.ts`) and is listed in `MaintenanceModule`.
- **Sweep.** The worker registers `reconcile.sweep` on the `maintenance` queue with `upsertJobScheduler('maintenance-reconcile', every 5 min)`. `ReconcilerRunner` runs each reconciler under its own Valkey lock (`lock:reconcile:<key>`), so an overlapping sweep skips it, and one failure never stops the others.
- **Live reconcilers:**
  - `workspace-purge-due`: enqueues `workspace.purge` with `jobId('workspace-purge', id)`.
  - `ai-run-payload-purge`: clears `ai_runs` payloads older than 30 days.
  - `mailbox-health-due`: enqueues `mailbox.health-check` for `CONNECTED`/`ERROR` mailboxes not checked for 24 h (ADR-0053; SMTP/IMAP and, since P3.1b, OAuth mailboxes, ADR-0054 §9).
  - `mailbox-token-refresh-due`: enqueues `mailbox.token-refresh` for active MAILBOX connections whose `token_expires_at` is within 15 min (job id `mbx-token` + mailbox id + expiry + hour, IDs only). The job refreshes under `lock:mbx-token:<connectionId>` with an optimistic write guarded on the old expiry; `invalid_grant` marks the connection `EXPIRED` and the mailbox `DISCONNECTED`, a transient error retries and is caught by the next sweep (ADR-0054 §8).
  - `sending-domain-dns-due`: enqueues `domain.dns-check` for domains with an active mailbox not checked for 24 h.
  - `mailbox-throttle-resume`: resumes `THROTTLED` pauses whose `health.pausedUntil` has passed.
  - `support-sessions-expired` (P6.1, ADR-0071): ends support access whose time is up and records it in both audit logs
  - `notification-email-pending` (P4.3, ADR-0067): queues notification emails whose job was lost. `notifications-purge`: deletes notifications after 90 days. (`credit-notices` became `billing.usage-alerts` in P5.3, ADR-0070.)

## 10. Repeatable schedules

| Job | Cadence | Notes |
|-----|---------|-------|
| `campaign.schedule-tick` | every 60 s | §7 |
| `inbox.sync-dispatch` | every 60 s | Selects mailboxes with `last_synced_at < now − 3 min` (≤ 50 per dispatch, oldest first) and enqueues `inbox.sync`. As built (ADR-0063): `upsertJobScheduler` on the `inbox` queue; mailboxes `CONNECTED`, `PAUSED` or `ERROR` (not `DISCONNECTED` or `EXPIRED`), not in backoff (`sync_retry_at`), in a workspace that is not deleted. Never blocked by credits, standing, a paused mailbox or a kill switch (essential processing, ADR-0062) |
| Reconcilers | every 5 min | §9 |
| `mailbox.token-refresh` | every 5 min (sweep) | As implemented: the `mailbox-token-refresh-due` reconciler enqueues OAuth tokens expiring within 15 min instead of a 10-minute schedule (ADR-0054 §8) |
| `domain.dns-check` | daily + on demand | As implemented: the `sending-domain-dns-due` reconciler enqueues domains 24 h after their last check instead of a 04:00 scheduler; after connect and on Re-check (ADR-0053 §7) |
| `mailbox.health-check` | daily | The `mailbox-health-due` reconciler; login recheck plus the 7-day bounce rate (MBX-06) |
| `ai.batch-poll`, `verify.batch-poll` | every 5 min while batches are open | `verify.batch-poll` deferred until volume needs the bulk-file API (ADR-0050) |
| `analytics.rollup` | hourly at minute 10 (what changed) + nightly 01:00 UTC (last 3 days and the consistency check) | ADR-0068 |
| `billing.trial-expiry` | hourly at minute 5 | Ends trials; sends read-only and payment notices that are due (ADR-0069) |
| `billing.period-rollover` | hourly at minute 20 | Credits of the running month that are missing (yearly plans, lost webhooks); payments nobody confirmed |
| `billing.usage-alerts` | hourly at minute 35 | Tells the Owner at 80% and 0 credits, 80% and 100% of the emails, and 90% of the contacts, once per period and limit (ADR-0070) |
| `billing.reconcile` | nightly 02:30 UTC | Compares every plan with Stripe and repairs it. Drift is logged as an error |
| Retention purges | nightly 02:00 UTC | [04-database.md](04-database.md) §10 |
| `notify.digest-dispatch` | every 15 min | Enqueues `notify.digest` for members whose local time is 07:00 to 12:00 and who had none today (`digest_sent_on`, claimed before sending). ADR-0067 §3 |

Schedulers are registered with `upsertJobScheduler` at worker startup (idempotent) and are owned by code, never created ad hoc.

## 11. Observability

Metrics per queue: depth by state, wait time (enqueue → start), processing duration, outcome counts, retries, delayed due to fairness, and oldest waiting job age. Alerts: oldest waiting > 10 min (`email-send`, `inbox`), failed jobs > 20 per 15 min per queue, scheduler tick missed > 3 times. See [12-observability.md](12-observability.md).

## 12. Operations

- **Bull Board** at `/admin/queues` (Super Admin + IP allowlist): inspect, retry and remove jobs. Retrying from Bull Board is safe because processors are idempotent.
  - *As implemented (ADR-0038, ADR-0071):* the API mounts it behind the rule of the Super Admin console: role, an address in `ADMIN_IP_ALLOWLIST` (empty means nobody) and a two-step check from the last 12 hours. Anyone else gets a 404. nginx applies the allowlist too.
- **Admin replay:** "Re-run failed items for entity X" in the Super Admin console enqueues fresh jobs with the same deterministic IDs.
- **Pause switches:** `queue.pause()` exposed via kill switches (pausing `email-send` globally is the "stop all sending" switch, ADR-0013).

## 13. Testing

- Processors are tested against real Valkey and PostgreSQL (Testcontainers) with a fake `Clock` and fake providers.
- Scheduler property tests: no double scheduling under concurrent ticks, caps never exceeded, windows respected across DST changes, fairness between two workspaces.
- Chaos test (Gate 3): kill the worker mid-send and flush Valkey, then verify zero duplicates and eventual delivery.
