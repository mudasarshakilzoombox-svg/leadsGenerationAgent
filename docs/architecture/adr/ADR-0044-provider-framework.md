# ADR-0044: Provider framework, credential vault and BYOK connections (P2.1)

- **Status:** Accepted · **Date:** 2026-12-01 · **Implements:** ARCHITECTURE rule 8, INTEGRATIONS.md §1 and §8, PRD DISC-01 (AC1 tested on save, encrypted, last 4 only; AC2 Error with the provider's message and a fix link), ADR-0011 (provenance), ADR-0021 (field encryption), TM-12 (secret leakage)

## Context
Phase 2 adds discovery, enrichment and verification, all of which call third-party providers.
Before P2.1:
- there was no wrapper for those calls;
- FieldCrypto existed but nothing used it;
- `provider_connections` could only be read;
- the Channels page showed "Add provider" as Coming soon.

At Gate 1 the owner picked **Hunter** as the first BYOK provider. On 2026-12-01 the owner chose
two things for P2.1:
- the catalog lists **Hunter only**, served by a fake until the P2.3 adapter;
- every call is metered in a **new `provider_calls` table**.

## Decision
1. **One module, `modules/integrations`** (it owns `provider_connections` and the new
   `provider_calls`; `pnpm boundaries` checks table ownership under `modules/`). INTEGRATIONS.md
   says `platform/integrations` and the prompt pack says `platform/providers`. Both are replaced
   by:
   - `domain/` (pure): failure classification, backoff, breaker state, key masking, message
     sanitising;
   - `infrastructure/`: transports, registry, adapters, fakes, breaker, recorder;
   - `application/`: `ProviderCaller`, `CredentialVault`, `ConnectionsService`, reconcilers.
2. **`ProviderCaller.call(ctx, operation)` is the only path to a provider.** For every call it
   applies, in order:
   1. the circuit breaker;
   2. the key (decrypted for a stored connection, or an unsaved key under test);
   3. the shared rate limit;
   4. attempts with a timeout, exponential backoff with full jitter and `Retry-After`;
   5. Zod normalisation through `ProviderHttp`;
   6. one `provider_calls` row;
   7. connection health;
   8. provenance.

   Logs carry the provider, the connection id and the outcome only. Interactive calls (a user is
   waiting) make at most 2 attempts, wait at most 2 s and time out after at most 10 s.
3. **Circuit breaker per provider, shared in Valkey** (`cb:<provider>:{fails,open,probe}`), so
   api and worker agree.
   - It opens after 5 consecutive failed calls, for 60 s.
   - Half-open lets one probe through (`SET NX`); its success closes the breaker.
   - **Only 5xx, timeouts and network errors count.** A customer's rejected key (401/403) or a
     4xx never opens the breaker for everyone.
   - Opening logs `provider.circuit_open` at warn level. That log is the alert hook.
4. **Rate limit per (provider, key):** the existing fixed-window `RateLimiter`, with scope
   `prov:<provider>` and the connection id.
   - A background call waits up to 2 s for a slot; anything longer throws `RATE_LIMITED` with
     `retryAfterSeconds`, so jobs can delay.
   - Each provider's rpm is in `provider-registry.ts` (Hunter 300).
5. **Provider HTTP client.** `ProviderHttpClient` is the one allowed use of the global `fetch` in
   backend code (rule 9's "provider HTTP client"). It:
   - calls https only, on the provider's exact allow-listed hosts;
   - refuses credentials in the URL;
   - treats a redirect as an outage instead of following it;
   - has a hard timeout and a 1 MB response cap.

   Keys go in headers, never in URLs. SafeFetch stays the client for user-influenced URLs.
6. **Credential vault.** `CredentialVault` wraps FieldCrypto with AAD = workspace ‖ connection id
   ‖ `credentials_encrypted`.
   - The key is **tested before it is stored**; the id is generated first (`uuidv7()`), because
     it is part of the AAD.
   - Only `secret_hint` (the last 4 characters) is ever returned.
   - **Rotating** tests the new key first and keeps the old one if the test fails.
   - **Revoking crypto-shreds:** the ciphertext and key version are set to NULL (a CHECK
     constraint enforces it), and the hint stays for history.
   - The `provider-credential-reencrypt` reconciler re-seals keys stored under an old key version
     after `APP_ENCRYPTION_ACTIVE_VERSION` changes.
7. **One active key per data provider and workspace** (partial unique index
   `provider_connections_active_data_key`).
8. **Metering in `provider_calls`** (scope `tenant-optional`, like `ai_runs`, so platform keys
   such as the P2.6 verifier can have no workspace).
   - Each row has the operation, outcome, HTTP status, attempts, latency, units and the
     provider's own cost.
   - It also records the actor, the entity, the background job and the `data_sources` id.
   - No payloads, keys or personal data.
   - Rows are purged after 90 days by `provider-calls-purge`.
   - BYOK calls cost 0 platform credits (PRD §8.4), so there is no credit hook here. Credit-priced
     calls (the verifier) reserve and settle through `billing` around `ProviderCaller`.
9. **Provenance through a port.** For a call that returns data and carries
   `ctx.provenance`, `ProviderCaller` calls `PROVENANCE_SINK`.
   - It is implemented by a new minimal `modules/prospecting` (`DataSourceRecorder`, owner of
     `data_sources`) and bound in `modules.ts`, so integrations never imports prospecting.
   - Field-level `field_provenance` rows are written by the P2.3+ callers in the same transaction
     as the contact writes.
10. **API:**
    - `POST /integrations` (Idempotency-Key);
    - `POST /integrations/:connectionId/test` (200 with the outcome; 10 per minute per
      connection);
    - `PUT /integrations/:connectionId/credentials` (Idempotency-Key and a recent password
      confirmation);
    - `POST /integrations/:connectionId/revoke` (204, idempotent).

    All are `integrations.manage` (Owner, Admin) and audited (`integration.connected`, `.tested`,
    `.rotated`, `.revoked`, ids only). Routes take the connection **id** instead of ARCHITECTURE
    §9.2's `/integrations/:provider/test`: ids are tenant-scoped (a foreign id is a 404) and allow
    several connections per provider later. `GET /integrations` now returns the masked connection
    and the `catalog` for this environment, and lists data-type connections only (mailboxes and
    calendars have their own lists).
11. **Fakes replay recorded fixtures through the real wrapper.**
    - `FixtureTransport` serves `packages/core/fixtures/providers/<provider>/*.json`.
    - The scenario is picked from the key: `fake_invalid_…` gives 401, `fake_ratelimited_…` 429,
      `fake_down_…` 503, anything else success.
    - So retries, the breaker, metering and error mapping run exactly as in production.
    - In real mode a provider is offered only once `realAdapter` is true. Hunter stays fake-only
      until P2.3 checks the request shape (`GET /v2/account`, `X-API-KEY`) against the live API.
      The fixtures follow Hunter's public docs and are re-recorded then.
12. **Channels UI.** It can:
    - add a provider: pick it, enter a password-type key field (with a link to where to find
      the key), and submit with "Test and connect";
    - from a row menu: test, replace the key, or revoke it (with a confirmation that names the
      consequence).

    An Error row shows the provider's message and a "Replace key" fix (AC2). Members and
    Read-only see a note instead of the actions. Users who sign in only with Google or
    Microsoft are pointed to "Set a password" to confirm a rotation. "Add provider" is Coming
    soon wherever the catalog is empty.

## Alternatives considered
- **In-process breaker (the `AiGateway` one).** Rejected: the api and the worker would each
  hammer a down provider separately.
- **Logs only, no `provider_calls`.** Cheaper, but there would be no per-call attribution or
  cost reporting from the database. The owner chose the table.
- **Provider-keyed routes (`/integrations/:provider/...`).** Rejected: they are not tenant-safe
  by id and assume one connection per provider forever.
- **Storing the provider's account email from the test call.** Rejected (data minimisation):
  only the plan name is read, for the success message, and nothing is stored.

## Consequences
- ➕ P2.3+ adapters only write `testCredentials` plus their capability calls. Resilience,
  metering, health and provenance come for free.
- ➕ A database or backup leak alone does not reveal keys, and a revoked key is gone.
- ➖ The fixed-window limiter can let a burst of up to 2× rpm through at a window edge. That is
  acceptable below the providers' own limits; a token bucket can replace it later.
- ➖ The Hunter request shape is unverified against the live API until P2.3.

## Verification
- **Unit:**
  - classification, backoff and `Retry-After`, breaker state, masking and sanitising;
  - the HTTP client's allow-list, redirects, timeouts and size cap;
  - the vault round trip, AAD mismatch and re-seal;
  - the Hunter adapter against the fixtures.
- **Core integration** (real Postgres + Valkey):
  - retry then success;
  - `Retry-After`;
  - the breaker opening, shared across instances, half-open probe, re-open;
  - an AUTH failure gives Error without opening the breaker;
  - the per-key limit;
  - provenance;
  - revoked and AAD-swapped keys are refused;
  - both reconcilers.
- **API integration:**
  - add, test, rotate (with re-auth) and revoke;
  - an invalid key gives 422 and stores nothing;
  - an outage gives 502 and stores nothing;
  - a duplicate gives 409;
  - the AC2 Error path;
  - the role matrix;
  - cross-tenant 404 on both paths;
  - no key in any response or audit row.
- **Web:** unit tests and a Playwright flow at 360 px and desktop, with axe.
