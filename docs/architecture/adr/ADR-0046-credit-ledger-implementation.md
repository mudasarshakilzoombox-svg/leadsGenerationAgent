# ADR-0046: Credit ledger implementation (P2.2)

- **Status:** Accepted · **Date:** 2026-12-02 · **Implements:** ADR-0018, 10-billing §5, PRD §8.4,
  BIL-03 (AC1 expiry, AC2 spend order, AC4 in-app part), ROADMAP Phase 2 "Credits (ledger)"
- **Replaces:** the credits stub of ADR-0041 (fake mode approved everything, real mode refused).

## Context
`credit_grants` and `usage_ledger` existed since the v1 schema, but nothing wrote them. Website
re-analysis and ICP generation already called a stub `CreditsService`. Phase 2 needs a real
ledger before verification, research and drafts start spending credits.

## Decision
1. **`CreditsService` in the billing module** keeps its class and DI token, so callers keep their
   injection. Every write runs in a tenant-client transaction under
   `pg_advisory_xact_lock(hashtextextended('credits:' || workspace_id, 0))`.
   - Ledger transactions use `maxWait`/`timeout` of 15 s, so a burst of reservations queues on
     the lock instead of failing on Prisma's 2 s default.
2. **`reserve({workspaceId, action, quantity, idempotencyKey, actorUserId, reference})`.**
   - The price is `CREDIT_COSTS_MILLI[action] × quantity`. Callers never pass raw amounts.
   - It returns `{ok: true, reservationId}` or
     `{ok: false, reason: 'INSUFFICIENT' | 'SPENDING_BLOCKED', required, available}`.
   - `creditRefusalError()` turns a refusal into 402 `CREDITS_INSUFFICIENT` with
     `{required, available}`, or 403 `WORKSPACE_RESTRICTED`.
   - Available = unexpired grant remainder − open reservations.
   - Spending is allowed for TRIALING, ACTIVE and PAST_DUE workspaces only. The PAST_DUE grace
     window is Phase 5.
3. **Replays of the same idempotency key.**
   - A RESERVED or SETTLED key returns the same row: never a second charge.
   - A RELEASED key re-opens the same row if the balance allows (a retry of the same work).
4. **`settle(workspaceId, id, {actualMillicredits?})`.**
   - Debits grants in spend order: TRIAL and PLAN, then PACK and ADJUSTMENT, each by soonest
     expiry, then age. The pure `allocate()` lives in `billing/domain`.
   - Records `grant_debits`.
   - If a grant expired since the reserve, the gap goes to `shortfall_millicredits` (absorbed by
     the platform, logged as `credits.settle_shortfall`).
   - Settling twice is a no-op.
   - **Settling a RELEASED row is a no-op** (logged): the customer is never charged after the
     fact.
5. **`release(workspaceId, id, reason)`** sets `usage_ledger.release_reason` (new column):
   `FAILED`, `CANCELLED`, `NOT_STARTED` or `RECONCILER_TIMEOUT`. It never refunds a SETTLED row.
6. **The trial grant is created in the workspace-creation transaction.**
   - `WorkspaceService.create` calls `CreditsService.grantTrial` (the workspaces → billing index
     import).
   - The grant is audited as `credits.granted`.
   - The `credit-trial-grant-missing` reconciler backfills trialing workspaces created before the
     ledger. There is no data migration.
7. **`credit-reservations-stale` reconciler** releases reservations untouched for 1 h, which
   covers a crash between reserve and settle.
8. **In-app notices are derived, not stored.**
   - `GET /billing/credits` returns `level` (`ok`, `low` from 80% used, `empty` under 1 credit).
   - The shell `CreditsBanner` shows `low` to the Owner (dismissible for the session) and `empty`
     to Owner and Admins.
   - No `notifications` table is needed yet. The 80% **email** is the Phase 5
     `billing.usage-alerts` job.
9. **Read API.** `GET /billing/credits` (balance, grants in spend order, level) and
   `GET /billing/credits/history` (signed cursor) are readable by every member.
   - The Billing summary and Analytics now report *available* credits (open reservations
     subtracted).
10. **The AI pipeline's `CreditPort` stays `NO_CREDITS`.** No pipeline-priced task exists yet;
    website extraction and ICP generation are billed by their callers. The adapter comes with
    P3.2 drafts.

## Alternatives considered
- **Emit a `workspace.created` event and grant the trial in a listener.** This is not atomic, and
  a lost event means a workspace without credits until a reconciler runs. The direct call in the
  same transaction is simpler and has no cycle.
- **A `notifications` table for threshold notices now.** Not needed: the level is computed from
  the ledger on read. Persisted notifications arrive with the notification centre.

## Consequences
- Fake mode no longer approves priced actions for free: dev workspaces spend real ledger credits.
  Seeded workspaces have PLAN grants; new workspaces get 150 trial credits.
- Credit operations are serialised per workspace, which is fine at expected rates (ADR-0018).

## Verification
- `packages/core/test/integration/credit-ledger.int.test.ts`:
  - 50 parallel reservations against 10 credits: exactly 10 succeed, the balance never goes
    negative;
  - replays create one row;
  - release, re-reserve, and settle after release;
  - spend order;
  - partial settle;
  - shortfall;
  - status gating;
  - history;
  - both reconcilers.
- `apps/api/test/integration/billing/credits.int.test.ts`: trial grant and audit, roles, the low
  level, history cursor, cross-tenant 404.
- Billing domain unit tests: the cost table equals PRD §8.4.
