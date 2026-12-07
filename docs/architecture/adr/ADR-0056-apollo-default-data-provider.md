# ADR-0056: Apollo as a second BYOK data provider, and the default data provider

- **Status:** Accepted · **Date:** 2026-12-07
- **Amends:** ADR-0044 (Hunter as the only catalog provider), ADR-0047 (discovery estimate counts
  provider searches), ADR-0055 (the workspace's *oldest* data key is used). Pulls part of PRD DISC-07
  (V1) forward: a second provider only, **no waterfall**. Amends INTEGRATIONS §2, §4 and §10, PRD
  DISC-01, DATABASE_DESIGN (`provider_connections`) and the ARCHITECTURE route table.
- **Owner decisions (2026-12-07):**
  1. **Build Apollo now, real mode off.** The adapter is built and tested against fixtures.
     `realAdapter` stays `false` until the owner has Apollo's written OK that its API may be used
     inside our product (Apollo API terms §3(g)(i)(1), flagged in GATE-1 §5) and
     `pnpm provider:check apollo` passes (`docs/LONG_LEAD_TASKS.md` item 14).
  2. **BYOK only.** Apollo is never our platform fallback (its terms forbid resale). Hunter stays the
     fallback of ADR-0055.
  3. **A default data provider, set on Channels.** With several data keys, an Owner or Admin marks
     one as the default. Until one is marked, the first key connected is the default.

## Context
Hunter's sign-up wants a work email, and some customers already pay for Apollo. The owner wants a
second source for discovery, Find email and Enrich company, without the complexity of a waterfall.

## Decision

### 1. Apollo adapter (`integrations/infrastructure/providers/apollo/`)
Behind the existing capability ports, so prospecting and enrichment are unchanged:

| Port | Apollo endpoint (REST v1, `X-Api-Key`) | Notes |
|------|----------------------------------------|-------|
| `testCredentials` | `GET /api/v1/auth/health` | Free. No plan name (`plan: null`) |
| `companySearch` | `POST /api/v1/mixed_companies/search` | Countries as English names, head counts as `"min,max"`, industries and keywords as keyword tags (Apollo's industry filter takes its own ids), revenue as one span. Accounts and organizations deduped; excluded domains removed after the search (no exclusion filter). Technologies reported as ignored. An unfiltered search is refused (`BAD_REQUEST`) without a call. `personalEmails` is unknown (null) |
| `peopleAtDomain` | `POST /api/v1/mixed_people/api_search` (free, no emails) then `POST /api/v1/people/bulk_match` (≤ 10 ids, `reveal_personal_emails: false`) | Only people Apollo has an address for are revealed (each reveal costs the customer an Apollo credit). Kept: an address with a usable `email_status` at the company's domain (or a subdomain). Seniority from the title first, then Apollo's level; department from Apollo's `master_*` codes |
| `emailFinder` | `POST /api/v1/people/match` | Confidence: verified 95, likely to engage 80, extrapolated or guessed 50, unverified 40; otherwise not found |
| `companyEnrichment` | `GET /api/v1/organizations/enrich` | Industry by reverse map, head count to our range, country name to ISO code, ≤ 50 technologies. 404 or no organization → null |
| `classifyFailure` | – | 403 → `PLAN_LIMITED` (endpoint not on the plan, master key or work-email account needed); 422 mentioning credits → `QUOTA_EXHAUSTED`; 401 and 429 by the generic mapping (Retry-After honoured) |

- Registry: `apollo` in `BYOK_PROVIDER_KEYS`, host `api.apollo.io`, 50 requests a minute, no
  `platformFallback`, `realAdapter: false`.
- Shared helpers move to `providers/people.ts` (seniority from a title, head counts, LinkedIn URLs).
- Fake: `createApolloFake()` replays `fixtures/providers/apollo/` with the shared key scenarios plus
  `fake_noaccess_…` (403), keywords `nothing`/`bulk`, `empty-`/`bulk-` domains and `nobody` last names.
- `pnpm provider:check apollo` (`APOLLO_CHECK_KEY`) checks health, a company search per mapped
  industry (so an Apollo industry name that matches nothing fails loudly), a people search with one
  bulk match, a people match and an organization enrich. `--record` redacts people's data.

### 2. Discovery cost unit
Hunter charges one search per company; Apollo one credit per email revealed. The registry gains
`discoveryUnit: 'SEARCH' | 'CREDIT'`; the estimate gains `providerUnit` (default `SEARCH` for stored
estimates). For `CREDIT`, `providerSearches` is the contact upper bound. The web labels the row
"{Provider} searches (up to)" or "{Provider} credits (up to)", and the confirmation text the same.

### 3. Default data provider
- Expand-only migration `20261210100000_default_data_provider`: `provider_connections.is_default
  boolean NOT NULL DEFAULT false`, plus the hand-written partial unique index
  `provider_connections_one_default_data` on `(workspace_id) WHERE is_default AND revoked_at IS NULL
  AND category = 'DATA'`.
- `DataProviderAccess` picks the live data key with a stored secret, ordered `is_default DESC,
  created_at ASC`. The rest of ADR-0055 is unchanged: a default in `ERROR` stays
  `DATA_PROVIDER_ERROR` (never silently another key or ours); no live key → our Hunter key.
- `POST /api/v1/workspaces/:workspaceId/integrations/:connectionId/default` (`integrations.manage`,
  Owners and Admins): in one transaction clears the previous mark and sets the new one; data keys
  only (422 `NOT_A_DATA_PROVIDER`); audited as `integration.default_set`; marking the current
  default again is a no-op. Returns the connection.
- `ProviderConnection.isDefault` in the API is the **effective** default (computed, so exactly one
  live data key is flagged). Revoking the default writes nothing extra: the oldest remaining key
  becomes the default.
- Web: with two or more data keys, Channels shows a "Default" badge and a "Make default" row action;
  Find Leads and the enrichment dialogs name the default provider.

### 4. Seed
The dev seed's keyless Apollo connection is now revoked (its data sources stay for provenance);
`DataProviderAccess` ignores keyless rows on older databases.

## Consequences
- Customers can bring an Apollo key once the owner switches real mode on; until then Apollo is
  available in fake mode only (development, CI, e2e).
- Apollo's 403 on free plans and its credit model are surfaced through the existing error kinds and
  the estimate's unit; customers pay Apollo directly, no platform credits.
- A waterfall (DISC-07) still needs its own decision; this ADR does not chain providers.
- Every new data provider must state its `discoveryUnit` and whether it gets `platformFallback`.
