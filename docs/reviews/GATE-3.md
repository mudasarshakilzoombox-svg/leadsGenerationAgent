# Gate 3 review: sending safety

- **Status:** **Test plan. Not yet run.** P3.1 to P3.6 are built on stacked branches (the last is
  `feat/inbox-sync`); none are merged. Nothing here is signed off.
- **Criteria:** ROADMAP Gate 3: "an internal dogfood campaign sends at least 500 emails across 3
  mailboxes (SMTP/IMAP and Microsoft) with zero duplicates, correct stops on reply, bounce and
  unsubscribe, and correct send windows. A chaos test (killing the worker and Valkey mid-send)
  produces no duplicates or lost sends. Unsubscribe works from Gmail and Outlook one-click UI. A
  Member's campaign cannot send without approval when the setting is ON."
- **How:** the automated fake-mode chaos run, then the owner's real run on staging. Both are in
  `infra/runbooks/gate3-chaos.md`.

## 1. Criteria, checks and evidence

| # | Criterion | Automated evidence (fake mode, CI or dev) | Owner run (real providers) |
|---|---|---|---|
| 1 | Zero duplicates over ≥ 500 emails across 3 mailboxes | Chaos run §1 (`dbDuplicates`, `deliveredDuplicates`); `send-engine.int.test.ts` (concurrent claims, replays, crash recovery) | Runbook §2: dogfood campaign, `gate3-duplicates.sql` sections 1–4 return no rows |
| 2 | Stop on reply | Chaos run (`inbound.sentAfterStop = 0`); `inbox-sync.int.test.ts` (reply on the thread and on a new thread, replay, UIDVALIDITY resync, SP-04 blocks the next step) | Runbook §3.1 on each mailbox kind |
| 3 | Stop on bounce | Chaos run (`hardSuppressed ≥ hardBounces`); `inbox-sync.int.test.ts` (hard DSN → BOUNCED + suppression; soft DSN → one retry); `send-engine.int.test.ts` (synchronous 5xx, auto-pause) | Runbook §3.3 |
| 4 | Stop on unsubscribe | Chaos run (mailto unsubscribes in `sentAfterStop`); `inbox-sync.int.test.ts` (mailto); unsubscribe page and one-click tests (P3.5) | Gmail and Outlook one-click buttons on a received outreach email; runbook §3.4 for the mailto reply |
| 5 | Correct send windows | `send-engine.int.test.ts` and the scheduler domain tests (windows, caps, spacing, ramp-up) | `gate3-duplicates.sql` section 7 (caps); spot-check send times against each recipient's window |
| 6 | Chaos: worker and Valkey killed mid-send, no duplicate or lost send | `node infra/scripts/gate3-chaos.mjs --drop-queues` | Runbook §2 step 2 |
| 7 | A Member's campaign cannot send without approval (setting ON) | Launch-approval API tests (P3.3) and the route-security test | Owner: a Member account submits; nothing sends until an Owner or Admin approves |
| 8 | Out-of-office pauses and resumes (SND-04 AC2) | `inbox-sync.int.test.ts` (pause until the return date, tick resume) | Runbook §3.2 |

## 2. To record when run

- Chaos run: the final `REPORT` JSON (messages, `unconfirmed`, `unconfirmedNotDelivered`,
  `inbound`), the command line and the commit.
- Dogfood campaign: the workspace id, the mailboxes (kind only, no addresses), the send count, the
  output of `gate3-duplicates.sql`, and each step of runbook §3 with the time it took.
- Any failure: what happened, the fix, and the rerun.

## 3. Known limits going in

- Microsoft and Gmail sends whose provider lookup finds nothing after a crash are recorded as sent
  with `delivery_unconfirmed` and never repeated (owner decision 2026-12-09).
- A message that fails processing every time holds its mailbox's inbox sync; it shows as
  `inbox_sync_lag` and as a sync error on the Channels card (ADR-0063 §3).
- The Graph and Gmail fakes serve fixtures, so their sync is covered by adapter tests and the
  owner's staging check, not by the chaos run.
