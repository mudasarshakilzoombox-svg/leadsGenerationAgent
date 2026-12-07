# ADR-0055: Our Hunter key as a fallback for discovery, Find email and Enrich company

- **Status:** Accepted · **Date:** 2026-12-06
- **Amends:** ADR-0011 (BYOK-only prospect data), ADR-0047 (discovery on the customer's key only) and
  ADR-0050 (find email and company enrichment on the customer's key only). Overrides PRD decision D2 for
  these three actions. Amends INTEGRATIONS §1, §2 and §8, PRD §8.4 and DATABASE_DESIGN (`discovery_runs`).
- **Owner decisions (2026-12-06):**
  1. **Our key as fallback.** A workspace's own data-provider key is used when it has one. Without one,
     discovery, Find email and Enrich company use our platform Hunter key. Connecting a key becomes
     optional.
  2. **1 credit per contact found** on our key: each new person with an email added by discovery, each
     email found by Find email. Enrich company costs **1 credit only when it filled at least one empty
     field**. Nothing found costs nothing. On the workspace's own key everything stays at 0 credits.
  3. **All plans, including the trial** (which spends its 150 credits).
  4. Before real mode is switched on, the owner confirms with Hunter that its terms allow our key to serve
     customers' searches (`docs/LONG_LEAD_TASKS.md`).

## Context
Without a key of their own, customers could not run discovery, Find email or Enrich company at all: the
Channels card asked every new workspace to sign up for Hunter first. The owner wants new customers to
start without a provider account, and to keep BYOK for customers who already pay for Hunter.

## Decision

### 1. Whose key is used (`DataProviderAccess`, integrations module)
One public service decides, so prospecting and enrichment never read `provider_connections`:
1. The workspace's oldest live (not revoked) data connection, if any → `BYOK`.
   A connection in `ERROR` stays `DATA_PROVIDER_ERROR`. We never switch to paid credits behind the
   customer's back while their own key is broken; they fix or remove it.
2. Otherwise our key, when this server has one → `PLATFORM`. Fake mode always has one
   (`fake_platform_key`). Real mode needs `HUNTER_API_KEY` and the adapter's `realAdapter` flag.
3. Otherwise `NO_DATA_PROVIDER` (422), as before.

**Update 2026-12-07:** Hunter's real adapter is on (the owner's `provider:check hunter` passed),
which enables customers' own Hunter keys in real mode. Our key needs one more flag,
`platformFallbackApproved` in the registry, set only after Hunter's written OK (decision 4); until
then `PLATFORM` is fake-mode only even when `HUNTER_API_KEY` is set.

`resolve()` serves requests (and throws the 422 reasons); `forJob()` serves runners (null when no key can
be used); `info()` answers the new `GET /api/v1/workspaces/:workspaceId/integrations/data-source`
(every role; `{source: BYOK|PLATFORM|NONE, provider, providerName, status, creditsPerContact,
creditsPerCompany}`), which the web uses to show the cost before acting.

### 2. Provider wrapper
- The registry gains `platformFallback: true` on Hunter. The definition stays `byok`, so the catalog and
  the add-key flow are unchanged.
- `ProviderCaller.call` accepts `ctx.platform: true`, refused for providers without `platformFallback`.
  `PlatformCredentials.keyFor('hunter')` returns `HUNTER_API_KEY` in real mode.
- Platform calls share the existing `'platform'` rate-limit bucket. `provider_calls` and `data_sources`
  rows carry a null `provider_connection_id`. Provenance is still recorded for every value.
- Our account's remaining searches are never shown to customers. A fatal error on our key (bad key,
  quota exhausted) is logged at error level for operations and shown as "temporarily unavailable",
  never as "your key".

### 3. Credits (`platform/billing/plans.ts`)
New actions in `CREDIT_COSTS_MILLI`: `DISCOVERY_CONTACT`, `EMAIL_FINDER` and `COMPANY_ENRICHMENT`, each
1,000 millicredits. All go through `CreditsService` reserve → settle/release with deterministic keys:

| Action | Hold | Key | Settled | Released |
|--------|------|-----|---------|----------|
| Discovery, per company | `min(contactsPerCompany, capacity)` credits before the paid Domain Search; on `INSUFFICIENT`, retried with the affordable whole credits and admission capped to them | `disc:{runId}:{companyIndex}` | `new × 1,000` after admission | when 0 are new |
| Find email, per contact | 1 credit | `find:{contactId}:{yyyymmdd}` | when an address is stored | otherwise |
| Enrich company, per company | 1 credit | `coenrich:{companyId}:{yyyymm}` | when `fillBlanks` filled ≥ 1 field | otherwise |

- Hunter Discover (company search) stays free. Duplicates, updates, suppressed and excluded people are
  free.
- A retried job replays the same key and is never charged twice. A crash between admission and settle
  can under-charge, never over-charge (the stale-reservation reconciler releases the hold).
- 0 affordable credits: a discovery run ends `COMPLETED` with `NO_CREDITS` and keeps what it found; an
  enrichment batch stops with `NO_CREDITS` and clears its markers.
- Requests pre-check a balance of at least 1 credit on our key (402 `CREDITS_INSUFFICIENT`). The four
  enrich endpoints now require a verified email, like every credit-spending route.

### 4. Discovery runs remember their source
Expand-only migration `20261209100000_platform_data_key`: enum `data_credential_source (BYOK, PLATFORM)`
and `discovery_runs.credential_source NOT NULL DEFAULT 'BYOK'`. Create, update and start store the source
with the provider and connection (null on `PLATFORM`). The estimate records `credentialSource` and
`discoveryCredits` (the most the run can cost). `start` refuses with 409 `CREDENTIAL_SOURCE_CHANGED` when
a key was added or removed since the estimate, so the user always confirms the cost that applies. A key
added mid-run does not change a running run.

### 5. Web
- Channels: the Data providers card says the key is optional and, without one, "Using our Hunter
  account" with the credit costs.
- Find Leads: the "Connect a data provider first" gate shows only when no key can be used (or the
  workspace's own key is broken). On our key the estimate shows "Discovery credits (up to)", the balance and a
  confirmation in credits; a `NO_CREDITS` run links to Billing.
- Records: Find email and Enrich on our key open the cost dialog first (disabled until the source is
  known).
- Billing history labels the three new actions.

## Consequences
- New customers can discover and enrich leads without a provider account; BYOK customers see no change.
- We carry Hunter's cost on our key. At 1 credit (≥ $0.008 in packs) per contact found, the margin
  depends on the Hunter plan the owner picks; PRD §8.6 guardrails apply.
- Real mode stays off until the owner confirms Hunter's terms, picks a plan, sets `HUNTER_API_KEY` and
  runs `pnpm provider:check hunter`.
- Every new data provider must decide explicitly whether it gets `platformFallback`.
