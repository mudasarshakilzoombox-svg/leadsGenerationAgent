# 11. Analytics Architecture

> Status: Draft for review · Related: [ADR-0025](adr/ADR-0025-postgres-analytics-rollups.md), PRD ANA-01 to ANA-09 and §13

> **As implemented (P5.1, [ADR-0068](adr/ADR-0068-analytics-rollups-reports.md)):** the event table is `message_events`. Rollups are per campaign and day and per mailbox and day, without per-step rows. Late, removed and same-day events are counted live, so pages are exact between rollups.

## 1. Approach

- **No separate warehouse or third-party product analytics at launch.** Customer analytics come from an append-only event table plus rollups in PostgreSQL. Our own product KPIs (activation, conversion, retention) are **derived from existing domain tables**. There's zero extra cost and no extra sub-processor.
- Rollups are **recomputable** from source tables at any time (idempotent), so a bug fix is a recompute, not a data migration.

## 2. Event taxonomy (`email_events`)

| `type` | Emitted by | When | `dedupe_key` |
|--------|-----------|------|--------------|
| `SENT` | email-engine | Provider accepted the message | `sent_{messageId}` |
| `FAILED` | email-engine | Permanent send failure | `failed_{messageId}` |
| `BOUNCED` | email-engine (`BounceProcessor`) | Refused while sending, or a hard or soft DSN matched (`metadata.bounceType`) | `bounce_{messageId}_hard`, `bounce_{messageId}_soft` |
| `REPLIED` | email-engine (inbox sync) | First human reply per enrollment | `reply_{enrollmentId}` |
| `POSITIVE_REPLY` | inbox (after classification or override) | Category ∈ {INTERESTED, MEETING_REQUEST} (first per enrollment). Removed if overridden to a non-positive category | `positive_{enrollmentId}` (as built, ADR-0065; confidence ≥ 0.7) |
| `UNSUBSCRIBED` | compliance | Unsubscribe applied | `unsub_{workspaceId}_{contactId}_{campaignId}` |
| `MEETING_BOOKED` | meetings | Meeting created with status BOOKED | `meeting_{meetingId}` (removed when the meeting is canceled) |
| `OPENED`, `CLICKED` | (V1, when tracking enabled) | | `open:{messageId}` (first only), `click:{messageId}:{linkId}` |

`email_events.dedupe_key` is **UNIQUE**, so emission is idempotent (`INSERT … ON CONFLICT DO NOTHING`). Overrides that invalidate an event delete it and mark its day in the same transaction (`AnalyticsInvalidation`). Every event carries `workspace_id, campaign_id, step_id, mailbox_id, contact_id, occurred_at`.

## 3. Metric definitions (single source: `packages/contracts/metrics.ts`)

| Metric | Definition |
|--------|-----------|
| Emails sent | count `SENT` |
| Hard bounce rate | count `BOUNCED` (hard) / (count `SENT` + hard bounces refused while sending) |
| Delivered | count `SENT` − hard bounces of sent emails |
| Reply rate | distinct enrollments with `REPLIED` / distinct enrollments with ≥ 1 `SENT` (per contact, not per email) |
| Positive reply rate | distinct enrollments with `POSITIVE_REPLY` / distinct enrollments with ≥ 1 `SENT` |
| Unsubscribe rate | count `UNSUBSCRIBED` / distinct enrollments with ≥ 1 `SENT` |
| Meetings booked | count `MEETING_BOOKED` |
| Meetings per 1,000 emails | meetings / sent × 1000 |
| New leads by tier | count `leads` created in range grouped by tier |
| Credits used | sum of settled `usage_records.quantity` (CREDITS) by action / 1000 |
| Cost per meeting (V1) | credits used (or internal cost for platform view) in range / meetings in range |

Attribution: replies, positive replies, unsubscribes and meetings are attributed to the **step of the last message sent before the event** and to the enrollment's campaign and mailbox.

## 4. Rollups

Tables (DATABASE_DESIGN.md §5.9): `campaign_daily_stats (campaign_id, date)`, `mailbox_daily_stats (inbox_connection_id, date)` and `analytics_rollup_state` (one row per workspace). Dates are the **workspace's default timezone** calendar date. A time zone change makes every day live until the next rollup rebuilds them.

| Schedule | Range |
|----------|-------|
| Hourly, minute 10 | From the earliest new or removed event, for workspaces that have one |
| Nightly 01:00 UTC | At least the last 3 days for all workspaces with events, then the check in §6 |

Which days a page reads from where:

| Day | Source |
|-----|--------|
| Before `liveFrom` | Rollups |
| `liveFrom` and later | `message_events` |

`liveFrom` is the earliest of the last rollup's own day, the day of the earliest removed event and the day of the earliest event stored since the rollup. No rollup or another time zone means everything is live.

Distinct-enrollment rates can't be summed across days, so dashboards compute rates for arbitrary ranges **directly from `email_events`** using `count(DISTINCT enrollment_id)` with the `(workspace_id, campaign_id, occurred_at)` index. Per-step figures come from events too. Rollups serve counts and charts. At launch scale (≤ 6M events/year) this is well within budget, and it's re-evaluated at 20M rows.

## 5. Dashboard data flow

```mermaid
flowchart LR
    ev[("email_events")] --> roll["analytics.rollup"]
    roll --> cds[("campaign_daily_stats")]
    roll --> mds[("mailbox_daily_stats")]
    cds --> q["insights read models"]
    mds --> q
    ev -- "distinct rates, today partial" --> q
    leads[("leads, meetings, usage_records")] --> q
    q --> api["GET /analytics/*<br/>60 s Valkey cache per workspace + params"]
    api --> ui["Dashboard tiles, charts"]
```

- `InsightsQueries` and `ReportQueries` (`modules/insights`) run read-only queries (it's allowed to read across module tables per ARCHITECTURE.md §6.3 rule 2) in the tenant context.
- Responses are cached for 60 s (`ws:{id}:analytics:{hash(params)}`). "Needs attention" counts (open respond tasks, drafts awaiting approval, launch requests, mailbox issues) are **not** cached.
- Ranges are whole days in the workspace time zone: today plus the 6, 29 or 89 days before. The comparison is the same number of days before that.

## 6. Correctness guarantees

- Automated **reconciliation test** (ANA-01 AC3): for seeded scenarios, dashboard values equal counts computed from raw `email_messages`, `meetings` and `leads`.
- A nightly check samples 20 workspaces and compares rollup totals with raw event counts for yesterday. Any mismatch alerts and triggers a recompute.

## 7. Exports (ANA-08)

`contacts.export` permission + recent re-auth. `POST /contacts/export`, `/exports/leads`, `/exports/campaign-results` and `/exports/meetings` stream the CSV in the response through `CsvExporter` (keyset pages, formula-escaped (TM-08), UTF-8 BOM), 10 per workspace, kind and hour, audited before the first byte, with no stored file (ADR-0049, ADR-0068). Meeting notes and email text are left out.

## 8. Platform analytics (Super Admin)

Computed in system context, never exposed to customers:

| View | Source |
|------|--------|
| Workspace directory metrics (SA-01): sends 7 d, bounce rate, unsubscribe rate, credit balance | rollups + `usage_records` |
| Abuse flags (SA-02): > 5% bounces or > 1% unsubscribes over 7 days | nightly job → `workspaces.sending_standing = WARNING` + alert |
| Product KPIs (PRD §13): activation, trial→paid, time to first launch, churn | derived from `workspaces`, `campaigns.launched_at`, `subscriptions`, `meetings` |
| Unit economics (PRD §8.6): cost per credit, gross margin | `ai_runs.cost_micros`, `usage_records.unit_cost_micros`, provider invoices |
| AI quality: draft approval-without-edit rate, classification override rate | `message_drafts`, `reply_classifications` |

## 9. Future

V1 adds the funnel (ANA-05) from `leads` and `discovery_runs` statuses, cost per meeting (ANA-06) and agency client reports (ANA-07: read-only share links with signed, revocable tokens scoped to one business profile and date range). Product analytics tooling (for example, self-hosted PostHog) is considered only if derived KPIs prove insufficient.
