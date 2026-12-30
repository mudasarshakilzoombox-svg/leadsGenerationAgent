# ADR-0069: Payments, subscriptions and credit packs with Stripe

- **Status:** Accepted · **Date:** 2026-12-30
- **Implements:** PRD BIL-01 to BIL-06; P5.2.
- **Accepts:** ADR-0019 (hosted checkout behind a port, state re-read from the provider).
- **Amends:** 10-billing §4, §6 and §7, 06-background-jobs, 09-multi-tenancy, DATABASE_DESIGN §5.8 and
  §8.1.
- **Owner decisions (2026-12-30):**
  1. **Stripe, with Stripe Tax.**
  2. An ended trial or plan makes the workspace **read-only, with warning emails. Nothing is deleted
     automatically yet**, and no email promises a deletion date.
  3. **Credit packs are for paid plans only.**
  4. Campaigns paused for a missed payment **resume by themselves** once it is paid. Campaigns a
     person paused stay paused.

## Context
The credit ledger, the plan catalog and empty billing tables existed, but nobody could pay, and no
trial ever ended. Three facts shaped the design:
- Stripe's customer portal cannot change a subscription with more than one product. Ours has a plan
  plus seat and mailbox add-ons.
- A yearly plan is paid once, but its credits are monthly.
- Webhooks arrive late, twice and in any order.

## Decision

### 1. Stripe as a platform provider
- `integrations` has a `stripe` adapter behind `PaymentsPort`, called through `ProviderCaller`
  (breaker, limits, metering). It uses Stripe's HTTP API with a **pinned version** and **no SDK**. Every
  write carries an idempotency key.
- Prices come from the plan catalog. `pnpm billing:prices` creates them in the owner's Stripe account
  and writes `STRIPE_PRICE_MAP_FILE`, which must match the catalog exactly or the app does not start.
  Clients send a plan, a pack and quantities, never a price.
- Test keys work at once. **Live keys are refused** (`realAdapter: false`) until the owner has run
  `pnpm billing:sandbox`. Without keys, Billing explains that payments are not set up.
- The fake keeps its state in files, serves its own payment, portal and invoice pages and sends signed
  webhooks. The worker CLI `dev:billing` renews, fails, pays, cancels, ends or refunds.

### 2. One way in: `SubscriptionSync`
Webhooks, the return page, plan changes and the nightly comparison all call it. It reads the
subscription and its invoices from Stripe, then applies them in one transaction under a per-workspace
lock.
- The answer to an older question never overwrites a newer one (`last_synced_at`).
- Our workspace and checkout ids are in Stripe's metadata and must match our own row. Otherwise
  nothing changes and an error is logged.
- The rules are pure functions in `billing/domain`.

### 3. Webhooks
- `POST /webhooks/stripe` sits outside `/api/v1`, has no session and keeps the raw body. Signatures are
  compared in constant time, may be 5 minutes old at most, and may be several during a secret rotation.
- `webhook_events` keeps each event once, with **ids only**, for 30 days. The answer goes out at once
  and `webhook.process` does the work. `webhook-events-pending` picks up lost and failed ones.
- An event only says where to look. Its amounts and states are never used.

### 4. States

| Confirmed by Stripe | Result |
|---|---|
| First payment | Active, plan limits, first credits |
| Renewal paid | New credits; the old ones end with their period |
| Payment failed | Past due, 7 days of grace in which everything works |
| Grace over | Campaigns pause (`PAST_DUE`), credits stop, nothing can be launched |
| Paid again | Active; the campaigns we paused resume |
| Plan ended | Read-only from the end of the paid period |

- Read-only workspaces can view and export. Inbox sync continues for 14 days; unsubscribe links always
  work. Choosing a plan restores everything.
- Notices to the Owner: trial ended (days 0, 14 and 25), plan ended (days 0 and 30), payment failed,
  sending paused. Each is stored once.
- A second plan for the same workspace is cancelled at once, its checkout ends as failed, and an error
  asks for a manual refund.
- Disputes are recorded and logged. Nothing happens automatically.

### 5. Credits
- Plan credits belong to a paid invoice and a month of it, so an event can never grant twice. A yearly
  plan gets one grant per month from the hourly job. Month ends are kept (31 January, 28 February,
  31 March).
- An upgrade adds the difference for the rest of the month.
- A pack counts only when the money has arrived, and is valid for 12 months. A pack refunded in full
  loses what is left of it. Partial refunds are only recorded.

### 6. Changing plan
- **Up** (a bigger plan, more add-ons, monthly to yearly): Stripe's own price for today is shown first,
  and the change is charged at exactly that price. It applies only when it is paid.
- **Down:** at the end of the paid period, through a Stripe schedule, and can be undone until then. It is
  refused with a list while use is above the new limits. If use grows afterwards, nothing is deleted;
  new items stay blocked.
- One change goes up or down, not both.
- The portal is for cards, invoices and cancelling. Plan changes must be off in its settings.

### 7. Deleting a workspace
`BillingLifecycle` implements `WorkspaceLifecycleHooks`: asking for deletion stops the renewal, a
restore brings it back unless the customer had stopped it, and the purge ends the subscription first and
copies the financial records to `billing_archives`. These hold ids and amounts, no personal data, and are
deleted after 7 years.

### 8. Access
- Changes need `billing.manage` (Owner). They work in read-only workspaces and are audited.
- The return page asks our server, which asks Stripe. The address itself proves nothing.

## Consequences
- A lost webhook costs time, not correctness: the return page, the hourly job and the nightly comparison
  reach the same state.
- Extra mailboxes are now part of the mailbox limit. Before, nothing read them.
- Prices change by a new catalog version, new Stripe prices and `legacy` entries for running plans.
- Real payments wait for the owner's Stripe account and sandbox run.

## Alternatives considered
- **Merchant of record (Paddle, Lemon Squeezy):** handles tax filing too, at a higher fee. Still possible
  behind the port.
- **Stripe's SDK:** a large dependency for about 15 calls, and it would bypass the provider wrapper.
- **Applying what events say:** fewer requests, but wrong after late or repeated events.
- **Changing plans in the portal:** not possible with add-ons.
