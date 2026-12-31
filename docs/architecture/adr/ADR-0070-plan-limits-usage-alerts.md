# ADR-0070: One service for plan limits, usage warnings and limit screens

- **Status:** Accepted · **Date:** 2026-12-30
- **Implements:** PRD §8.3, §9.1, BIL-03 AC4; P5.3.
- **Amends:** 10-billing §1, §3 and §7, 06-background-jobs, ADR-0046 and ADR-0067 (credit notices),
  ADR-0057 (active-campaign slots).
- **Owner decisions (2026-12-30):**
  1. When all emails of the month (or the trial) are used, the Owner is told **in the app and by
     email**.
  2. The warning emails (80% of credits, 80% of emails, 90% of contacts) are **optional, on by
     default**.
  3. At the contact limit, a restore brings back **only what fits**. The rest are skipped with a
     reason.
  4. A campaign the **system** paused and will resume by itself **keeps its slot**. A campaign paused
     by a person frees it.

## Context
Most limits were enforced, but by separate code that did not agree:
- Custom limits did not count for active campaigns, nor on the Billing page.
- Discovery and imports counted contacts once and then trusted that number, so two running together
  could pass the limit. Restoring did not check it at all.
- The Usage tab and the downgrade check counted disconnected mailboxes; the limit itself does not.
- Nobody was warned before a limit stopped them, except for credits in the app.

## Decision

### 1. `EntitlementService` (in `modules/billing`)
- Every limit = plan + bought seats and mailboxes, replaced by a custom limit (`entitlements`,
  `OVERRIDE`) until it expires. The calculation is pure (`billing/domain/entitlements.ts`). `null` means
  unlimited.
- `get` is cached in Valkey (`ws:{id}:entitlements`, 5 minutes, never past the expiry of a custom limit)
  and is **for screens and warnings only**. Without Valkey it reads the database.
- **Everything that allows or refuses reads the database** (`fresh`, `room`, `assertRoom`). An upgrade
  counts at once, and a stale cache can never let anyone past a limit.
- `room` takes a per-workspace advisory lock for that limit, then counts, in the caller's transaction.
  The caller supplies the count, because the rows belong to its module.
- `SubscriptionSync` clears the cache after commit. The custom-limit tool (P6.1) must call `invalidate`.
- `PlanLimitPolicy` is gone. There is no separate `QuotaService`. `EmailAllowance` keeps its
  reservations and takes its limits from the same calculation.

### 2. Enforcement
- **Contacts:** counted under the lock in every write batch of discovery, import, manual add and
  restore. Discovery also looks for room before each paid search. What does not fit is not saved and
  not charged. A restore skips it with `CONTACT_LIMIT`, or reports `contactsNotRestored` for the
  contacts of a restored company. These stay restorable until their 30 days end.
- **Active campaigns:** `ACTIVE`, `SCHEDULED`, and `PAUSED` with a reason that resumes by itself
  (`AUTO_RESUMING_PAUSE_REASONS`). `CAMPAIGN_SLOT_WHERE` is the one definition for the launch check, the
  Billing page and the downgrade check. Resuming automatically therefore never passes the limit.
- A workspace over a limit after a downgrade loses nothing. It only cannot add more.

### 3. Warnings
- `billing.usage-alerts` runs hourly on the `billing` queue and replaces the `credit-notices`
  reconciler.

| Notice | When | Email |
|---|---|---|
| `credits.low` | 80% used | Optional |
| `credits.empty` | None left | None |
| `usage.emails_low` | 80% of the month, or of the trial | Optional |
| `usage.emails_reached` | Campaigns paused at 100% | Always |
| `usage.contacts_high` | 90% stored | Optional |

- `usage.emails_reached` is written when the scheduler pauses the campaign. The hourly job is only the
  safety net.
- Only the Owner is told, once per period **and limit**: a bigger plan or a new month starts fresh. No
  80% notice follows one for 100%. Read-only and closed workspaces get none.
- Rows hold numbers and a period, no names. Emails link to Billing.

### 4. Screens
- `LimitReachedPanel` takes the API's `{key, used, limit}` and is the only place that decides what to
  offer: buy one more, upgrade, or make room. Only Owners see how to pay; others are told to ask the
  Owner.
- Launch checks carry the same `limit` object.
- Billing has a meter for every limit, with its state in words as well as in colour.

## Consequences
- No migration and no new routes.
- Writers of contacts in one workspace wait for each other for the length of a batch.
- Someone who upgrades can see the old limits on screen for a moment if a read raced the commit, at
  most 5 minutes. No decision uses them.

## Alternatives considered
- **Cached limits for enforcement too:** saves one small query per write, and lets a stale value refuse
  a customer who has just paid.
- **Counters instead of counting:** faster for very large workspaces, but they drift. Counting an
  indexed workspace is fast enough for the largest plan.
- **Refusing a whole restore that does not fit:** simpler, but the customer would have to guess how many
  do.
