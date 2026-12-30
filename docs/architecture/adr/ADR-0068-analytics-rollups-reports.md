# ADR-0068: Exact analytics from rollups, reports and exports

- **Status:** Accepted · **Date:** 2026-12-30
- **Implements:** PRD ANA-01 to ANA-04 and ANA-08; P5.1.
- **Amends:**
  - ADR-0025 and 11-analytics §3 to §7 (rollup shape, live days, bounce rate, exports).
  - DATABASE_DESIGN §5.9 (no per-step rows, no cost columns, one state row per workspace).
  - ADR-0035 (ranges were 7, 30 or 90 times 24 hours back from now).
- **Owner decisions (2026-12-30):**
  1. Ranges are **whole days in the workspace time zone**: today plus the 6, 29 or 89 days before.
     The previous period is the same number of days before that.
  2. **Bounce rate = hard bounces / (sent + refused while sending).**
  3. Exports **download directly**, like contacts. No file is stored.

## Context
Every report counted all message events on each page load. That gets slower with volume. Reading the
code also showed wrong numbers: soft bounces counted as hard, meetings had no step or mailbox, and
"Replies waiting for you" counted unread threads.

## Decision

### 1. Events
- Every event names its campaign, step, mailbox, contact and time where they are known. Meetings now
  take the step and mailbox of the last email sent, like replies. The migration fills this in for
  meetings logged before.
- An erasure keeps `bounceType` on bounce events. Hard and soft can also be read from the dedupe key
  (`bounce_{message}_soft`), which covers events erased earlier.
- "Refused while sending" is a hard bounce whose message has no `SENT` event.
- Replies people write in the inbox create no event.

### 2. Rollups
- A new `analytics` module owns `campaign_daily_stats`, `mailbox_daily_stats` and
  `analytics_rollup_state`. Everything in them can be rebuilt from `message_events`.
- **No per-step rows.** Step reports need distinct people, which only events can give, and stored step
  numbers would go stale when steps are reordered.
- **No cost columns** until cost per meeting (ANA-06, V1).
- `analytics.rollup` runs hourly (minute 10) for workspaces with new or removed events or a new time
  zone, and nightly at 01:00 UTC for the last 3 days of every workspace that sends. A run replaces a
  workspace's days in one transaction, holding its state row, so repeating it changes nothing.

### 3. Exact at any moment
Pages never wait for a rollup and never show a stale count:
- Days before `liveFrom` are read from the rollups. All later days are counted from events.
- `liveFrom` is the earliest of: the first day the last rollup could not finish (its today), the day
  of the earliest removed event, and the day of the earliest event **stored** since the rollup.
- Without a rollup, or when the time zone changed, everything is counted from events.
- Removing an event (a changed reply category, a canceled meeting) marks its day in the same
  transaction through `AnalyticsInvalidation`.
- Events of the last 10 minutes before a rollup count as new again, because an event is dated when its
  transaction begins and becomes visible when it commits.
- The nightly pass compares yesterday for 20 random workspaces with the events. A difference is logged
  with ids only and that workspace is rebuilt.

### 4. Reports
- `GET /analytics`, `/analytics/campaigns/:id`, `/analytics/deliverability` and `/analytics/usage`: every
  role, 60 per minute per workspace.
- Figures are cached in Valkey for 60 seconds per workspace, report and parameters. "Needs attention"
  and everything about the reader are never cached. Without Valkey the figures are computed.
- "Replies waiting for you" is the number of open `RESPOND_TO_REPLY` tasks.
- Rates are per person contacted **in the range**. A reply counts on the day it arrives, so a short range
  after a large send can show more replies than people contacted, and a rate above 100%.
- The mailbox auto-pause keeps its own rule (hard bounces / sent over 7 days, ADR-0053). Its limits are
  now shared constants, so the page cannot name a wrong number again.
- Analytics lists the 100 newest campaigns; the campaign results export has all of them.

### 5. Exports
- `POST /exports/leads`, `/exports/campaign-results` (with a range) and `/exports/meetings`:
  `contacts.export` (Owner, Admin), recent re-auth, 10 per hour each, audited with counts before the
  first byte, streamed in pages with formula-escaped cells. `CsvExporter` is the shared writer; the
  contacts export uses it too.
- Meeting notes and email text are not exported.

## Performance
Median of 5 runs of the Analytics page queries on a development laptop: a workspace with 200,000 events
over 180 days, 50 campaigns and 10 mailboxes, next to another workspace of the same size.

| Queries | 30 days | 90 days |
|---------|---------|---------|
| Before this change | 672 ms | 1,969 ms |
| New, with rollups | 177 ms | 242 ms |
| New, before the first rollup (all live) | 838 ms | 2,438 ms |

A campaign report over 90 days takes 81 ms. The first rollup of the 200,000 events takes 2.6 s, an
hourly one 0.1 s. `EXPLAIN` shows index scans for today's events and for late events. Counting
distinct people over 90 days reads the workspace's events through a bitmap scan (115 ms); it is the
part that grows with volume.

## Consequences
- Bounce rates change once with this release: soft bounces no longer count, and refused emails are now
  part of the denominator.
- A missed or failed rollup costs speed, never correctness.
- Each new way to remove or move an event must call `AnalyticsInvalidation`.

## Alternatives considered
- **Rollups only, with "today" up to an hour old:** simpler, but late replies and changed categories
  would show wrong numbers until the next run.
- **Stored export files with signed links (11 §7):** needed for exports that take minutes. Streaming
  keeps no copy of personal data.
