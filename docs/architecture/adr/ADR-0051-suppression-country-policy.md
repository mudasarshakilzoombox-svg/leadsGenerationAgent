# ADR-0051: Compliance part 1: suppression lists and the recipient country policy (P2.7)

- **Status:** Accepted · **Date:** 2026-12-04
- **Implements:** PRD CMP-01 (suppression list) and CMP-02 (country outreach policy). Amends SECURITY §10.2
  (the CA row of the regime table, the strict-consent list, audit events), DATABASE_DESIGN (suppressions as
  implemented, the settings keys) and ADR-0050 decision 2 (INVALID and DISPOSABLE now join the list).
- **Owner decisions (2026-12-04):**
  1. **Blocked without consent by default: DE and AT only.** The catalog is versioned code, and counsel
     extends it before launch.
  2. **Protected from removal:** `UNSUBSCRIBED`, `COMPLAINT`, `ERASURE_REQUEST` and `OBJECTION`. `MANUAL`,
     `EXISTING_CUSTOMER`, `COMPETITOR`, `HARD_BOUNCE` and the new `INVALID_ADDRESS` can be removed.
  3. **Blocked-country contacts are admitted and flagged.** Enrollment and SendPolicy SP-07 (Phase 3)
     enforce the block, as ADR-0042 already did for ICP targeting. Admission skips nothing for country.
  4. **One warning-countries attestation per workspace** covers every `ALLOW_WITH_WARNING` country and
     unknown countries. Each per-country override needs its own attestation. CA and AU keep their own
     one-time implied-consent attestation.

## Context
Records enter a workspace through discovery (ADR-0047), CSV import (ADR-0048) and manual add (ADR-0049), and
are verified and enriched afterwards (ADR-0050). Each admission path already asked the read-only
`SuppressionChecker` (HMAC email hash, domain and parent domains), but nothing could write to the list, and
the recipient country policy existed only in SECURITY §10.2. Two paths could still charge for a suppressed
contact: a verification requested before the address was suppressed, and homepage research for a company
on a suppressed domain.

SECURITY §10.2 contradicted itself on Canada: the regime table said `ALLOW_WITH_WARNING`, while the launch
table, ADR-0013 and PRD CMP-02 AC1 say `ALLOW` with the implied-consent attestation. By precedence (PRD →
ADRs → docs) the launch table wins, and the regime row is corrected.

## Decision

### 1. Suppression list (compliance module)
- **Writer.** `SuppressionWriter` (shared by API and worker) inserts address entries (`email_hash` with
  `EMAIL_HASH_PEPPER`, plus `email_normalized` for display and search) and domain entries (normalized,
  `www.` and URL parts dropped) with `createMany … skipDuplicates`, in batches of 1,000. The partial unique
  indexes make a re-add a no-op: an existing entry, including a protected one, keeps its reason.
- **Service (API).** `SuppressionService` lists with a keyset cursor (newest first) and searches by escaped
  `ILIKE` on `email_normalized` and `domain` (trigram indexes). A query that is a valid address also
  matches its hash, so hash-only entries kept after an erasure are found. Adding returns 201, or 200 with
  `alreadySuppressed` and the existing entry. Removing a protected entry is 409 `SUPPRESSION_PROTECTED`.
  Removing never touches contacts.
- **CSV upload.** A multipart file (≤ 1 MB, ≤ 10,000 data rows) processed in the request: columns named
  `email`/`domain`/`website`, or the first column (a header-looking first row is skipped). Every row gets
  the chosen manual reason. The answer counts `added`, `alreadySuppressed` and `invalid`, with the first 50
  unreadable rows. Limited to 10 uploads per hour per workspace.
- **Audit.** `suppression.added` and `suppression.removed` (kind and reason) and `suppressions.imported`
  (counts). Never the address, the domain or the note.
- **`INVALID_ADDRESS`** is a new reason. The verification runner adds INVALID and DISPOSABLE results
  (`source_type = 'email_verification'`, `source_id` = the contact), including fresh copies of an earlier
  result. Existing rows are not backfilled.
- **Closed charge gaps.** `VerificationRunner` checks the list before reserving a credit (a contact
  suppressed after its request is skipped and its marker cleared). Homepage research skips a suppressed
  domain both at request time (reason `SUPPRESSED`) and in the runner, before reserving.
- `compliance.manage` (Owner, Admin) guards every route, reads included (CMP-01 AC1).

### 2. Recipient country policy
- **Catalog** `platform/compliance/country-policies.ts`, version `2026-12-04.1`: US, GB, IE, CA, AU →
  `ALLOW` (CA and AU need the implied-consent attestation); DE, AT → `BLOCK_WITHOUT_CONSENT`; every other
  ISO code and an unknown country → `ALLOW_WITH_WARNING`. Plain-language notes per country (GB: sole traders
  need consent).
- **Evaluator** `evaluateCountryPolicy({country, lawfulBasis}, workspacePolicy)` in `compliance/domain` (pure)
  returns `{policy, status: ALLOWED | NEEDS_ATTESTATION | BLOCKED, reason, unknownCountry, note}`:
  `BLOCK_WITHOUT_CONSENT` allows only `lawful_basis = CONSENT`; an override allows the country with its own
  attestation; CA and AU need the implied-consent attestation; warning and unknown countries need the
  warning attestation. Enrollment and SendPolicy SP-07 call it in Phase 3 (with
  `workspaceCountryPolicy(settings)`); contact read models call it now.
- **Attestation texts** are versioned constants in `@lga/contracts` (`ATTESTATION_TEXTS`). The UI shows the
  exact text, the API requires `{accepted: true, textVersion}` and refuses an outdated version (422
  `ATTESTATION_TEXT_OUTDATED`). A record counts only while its version is current, so a changed text means
  accepting again.
- **Storage** in `workspaces.settings` (as DATABASE_DESIGN planned): `countryPolicyOverrides.<CC> = {policy,
  attestedByUserId, attestedAt, textVersion}` and `complianceAttestations.<KEY> = {attestedByUserId,
  attestedAt, textVersion}`. The workspaces module owns the table, so compliance writes through
  `WorkspaceSettingsService.setComplianceEntry`: one atomic `jsonb_set` (or `#-` to clear) that bumps
  `row_version` and writes the audit row in the same transaction. A concurrent settings PATCH then gets 412
  instead of overwriting. Malformed sections parse to "no overrides, nothing accepted".
- **Audit.** `country_policy.override_set` (country, from, to, text and catalog versions),
  `country_policy.override_cleared`, `compliance.attestation_accepted` and `compliance.attestation_revoked`.
  Choosing the default again clears the override.

### 3. API and UI
- Routes under `/workspaces/:id`: `GET/POST /suppressions`, `POST /suppressions/import?reason=`,
  `DELETE /suppressions/:id`, `GET /compliance/country-policy`, `PUT/DELETE
  /compliance/country-policy/overrides/:country`, `POST/DELETE
  /compliance/country-policy/attestations/:key`. OpenAPI tag `Compliance`.
- Contact items carry `countryPolicy {policy, status, reason}`. Contact detail adds the note,
  `unknownCountry` and `suppressed`.
- Web: `/[workspace]/settings/compliance` with two tabs (suppression list; country policy with the two
  attestation cards and a countries table with a change dialog), linked from a Compliance card on
  Settings. The contact grid shows a badge for contacts blocked by their country (consent needed); a
  missing workspace attestation would otherwise mark almost every row, so it is shown on the contact
  detail (status and note for every contact) and on the compliance page. Contact detail also shows a
  "Suppressed" banner.

## Consequences
- No admission path can add or charge for a suppressed address or domain, and the list is manageable by
  Owners and Admins.
- The country policy is configurable and every change is attributable to a person and a text version.
- Phase 3 enrollment and SP-07 only need to call the evaluator; no schema change is required.
- Not in this step: unsubscribe handling and complaint processing (Phase 3), DSAR (CMP-04), the audit-log
  viewer (CMP-06), platform-wide suppression.

## Alternatives considered
- **A `country_policy_overrides` table.** Rejected for now: a handful of keys per workspace, read on every
  contact list, fits the settings JSON the docs already planned; the atomic JSONB write keeps the audit trail
  and optimistic concurrency.
- **Skipping blocked-country contacts at admission.** Rejected (owner decision 3): a consent basis can be
  added later, and ICP targeting already keeps such contacts visible.
- **Asynchronous CSV processing.** Rejected at 1 MB / 10,000 rows: one request is fast and needs no job or
  file storage.
