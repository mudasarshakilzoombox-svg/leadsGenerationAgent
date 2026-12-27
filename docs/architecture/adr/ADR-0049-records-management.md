# ADR-0049: Records management: grids, bulk actions, manual edits, soft delete, export (P2.5)

- **Status:** Accepted · **Date:** 2026-12-03
- **Implements:** PRD DISC-05, DISC-06, CMP-03 (and the SCO-05 list basics). Amends SECURITY §3.2 and §7.4,
  and 11-analytics §7 for contacts.
- **Owner decisions (2026-12-03):**
  1. Build the contacts CSV export now (pulled forward from Phase 5 ANA-08): Owner/Admin only, with re-auth.
  2. "Members edit, Admins delete": a new `contacts.edit` for Owner, Admin and Member, and a new
     `contacts.delete` for Owner and Admin.
  3. Deleted records can be restored for 30 days. After that a nightly purge deletes them permanently.
  4. "Add to list" from Contacts picks a list and an ICP. Contacts without a lead for that ICP get one.

## Context
Discovery (ADR-0047) and import (ADR-0048) fill workspaces with thousands of records. Companies and Contacts
were read-only lists with a single search and one filter (ADR-0035). The PRD asks for:
- filters, sorts and column visibility, with 50 rows in under 1 s at 1M contacts (DISC-05 AC1/AC2);
- multi-select bulk actions (AC3);
- manual add and edit with a lawful basis, and the source of each field shown (DISC-06, CMP-03).

The permission catalog had no write permission for records, and the schema had no optimistic-concurrency
column on companies or contacts.

## Decision

### 1. Permissions (`platform/tenancy/permissions.ts`)
| Permission | Owner | Admin | Member | Read-only |
|------------|:-----:|:-----:|:------:|:---------:|
| `contacts.edit`: add, edit, exclude/include, lead lists | ✅ | ✅ | ✅ | — |
| `contacts.delete`: soft delete and restore | ✅ | ✅ | — | — |
| `contacts.export` (unchanged), plus `@RequireRecentAuth` | ✅ | ✅ | — | — |

Reads stay open to every member. The bulk endpoint takes `contacts.edit`. For `delete` and `restore` the
service also requires `contacts.delete` (403 `PERMISSION_DENIED`).

### 2. Schema (expand-only migration `20261205100000_records`)
- **`row_version`** on `contacts` and `companies` (int, default 1, CHECK ≥ 1):
  - detail GETs return `ETag: W/"n"`;
  - PATCH needs `If-Match` (428 when missing, 412 when stale);
  - each write increments the column.
- **Hand-written indexes** (commented in the schema):
  - **Trigram GIN:** `contacts.email_normalized`, `contacts.title` and `companies.domain`. Those on
    `full_name` and `name` already existed.
  - **Partial btree `WHERE deleted_at IS NULL` on contacts:** `(workspace_id, email_status)`,
    `(workspace_id, source)`, `(workspace_id, country)`, `(workspace_id, full_name, id)`.
  - **Partial btree `WHERE deleted_at IS NULL` on companies:** `(workspace_id, industry)`,
    `(workspace_id, hq_country)`, `(workspace_id, employee_range)`, `(workspace_id, name, id)`.
  - **Recently deleted and the purge:** `(workspace_id, deleted_at) WHERE deleted_at IS NOT NULL` on both
    tables.
- **No new tables.** Writes live in `prospecting`, which owns Company, Contact, Lead, LeadList, DataSource
  and FieldProvenance. Reads stay in `prospects`.

### 3. Grid reads: filters, sorts, cursor
- **Query params are flat and allowlisted:** `?country=DE&country=FR` or `?country=DE,FR`. At most 50 values
  per filter; each value is checked against the contract's enums.
  - We do not use the `filter[x]` syntax in 03-api, so all list endpoints keep one style.
  - **Contacts:** `emailStatus`, `status`, `source`, `country`, `seniority`, company `industry` and
    `employeeRange`, `companyId`, `icpId` + `tier` (through leads), `createdFrom`/`createdTo` (inclusive UTC
    days), `deleted`.
  - **Companies:** `industry`, `employeeRange`, `hqCountry`, `status`, the created range, `deleted`.
- **Search (`q`, max 100):** ILIKE over the trigram-indexed columns.
  - Contacts: name, email, title. Companies: name, domain.
  - `%`, `_` and `\` are escaped (`escapeLike`). Prisma `contains` does not escape them.
- **Sorts** (allowlist): `-createdAt` (default), `createdAt`, `name`, `-name`. For contacts, `name` is
  `full_name`, which can be null; nulls sort last when ascending.
- **Keyset cursor** (`platform/pagination/cursor.ts`): the cursor is signed and carries `{sort, value, id}`. A
  cursor used with a different sort returns 400.

### 4. Manual add and edit (DISC-06, CMP-03)
- **Manual add** (`POST /contacts`, Idempotency-Key):
  - **Required:** `lawfulBasis`, and an email or a first and last name.
  - **Rejected with 422:** an invalid or webmail address (business contacts only), a suppressed address or
    domain, an excluded company.
  - **Other responses:** a live duplicate returns 409 with `contactId`; the stored-contact plan limit returns
    402 (checked under the workspace limit lock).
  - **Writes:** one `data_sources` row (`MANUAL`, provider `manual`, the lawful basis), then
    `admitContact(source MANUAL)` with a company upsert by domain, field provenance and an optional lead for
    the chosen ICP.
- **Manual add company** (`POST /companies`) works the same way. A duplicate domain returns 409.
- **Edit** (PATCH):
  - Only changed fields are written; a blank value clears a field.
  - A new email is checked like a new contact, and `emailStatus` goes back to `UNVERIFIED`.
  - `fullName` is recomputed from first and last name.
  - Each edit writes one `MANUAL` `data_sources` row. For each changed field, the old `field_provenance` row
    is replaced by one pointing at that source, keeping one row per field.
  - Audit (`contact.updated` / `company.updated`) records the field **names** only, never values.
- **Data sources panel (CMP-03):**
  - a summary of how the contact was collected, its lawful basis and the date;
  - then, per field: source type, provider, lawful basis and date.

### 5. Status, soft delete and purge
- **Exclude:** sets contact `DO_NOT_CONTACT` or company `EXCLUDED`, with an optional reason. Include returns
  it to `ACTIVE`.
  - These are workspace choices, separate from suppression (CMP-01), which is the compliance list.
  - Admission already skips excluded companies. Enrollment will skip both (Phase 3).
- **Delete** sets `deleted_at`.
  - Deleting a company also soft-deletes its active contacts with the **same timestamp**. Restoring the
    company restores exactly those contacts.
  - Deleted rows leave every read, count and lead list.
- **Restore** works within 30 days. It is skipped with a reason when the record is too old
  (`RESTORE_EXPIRED`) or when its email or domain now belongs to a live record (`EMAIL_TAKEN` /
  `DOMAIN_TAKEN`; the partial unique indexes allow that).
- **Purge reconciler `records-deleted-purge`** (maintenance queue, batches of 500):
  - hard-deletes contacts deleted more than 30 days ago, then companies deleted more than 30 days ago that
    have no contacts left;
  - leads, list memberships and provenance go with them;
  - a contact with outreach history (recipients, conversations, messages, events, unsubscribes, meetings) is
    kept until the erasure procedure (DATABASE_DESIGN §8.3) handles it, so the audit trail stays intact.

### 6. Bulk convention
- `POST /contacts/bulk` and `/companies/bulk` take `{action, ids (≤ 500), reason?}` and an Idempotency-Key.
  They run synchronously.
- Response: `{action, updated, skipped: [{id, reason}]}`. Ids from another workspace or already deleted are
  `NOT_FOUND`; records already in the target state are `ALREADY`.
- One audit row per call (`contacts.bulk_<action>` / `companies.bulk_<action>`) with the count and ids.
- Larger selections ("all matching the filter") are not offered yet. They would need a job and a DB status
  (rule 5).

### 7. Lead lists (SCO-05 basics)
- **Endpoints:** create, rename, soft delete, add members, remove members (`contacts.edit`).
- **Adding members** takes either `{leadIds}` or `{contactIds, icpId}`.
  - The ICP must be active.
  - Contacts without a lead for that ICP get one, with a persona segment from the ICP.
  - Excluded and deleted contacts are skipped.
  - Duplicates are counted as `alreadyInList`.

### 8. Contacts export (deviation from SECURITY §7.4 and 11-analytics §7)
- **Endpoint:** `POST /contacts/export` with the grid filters as a JSON body.
- **Access:** `contacts.export`, a recent sign-in, 10 per workspace per hour.
- **Format:** the CSV is **streamed in the response**, in keyset pages of 1,000 rows. It starts with a UTF-8
  BOM, and every cell is formula-escaped (`csvCell`).
- **Headers:** `attachment`, `no-store`, `nosniff`, `X-Export-Count`.
- **Deviation:** no file is written. There is no object store yet (ADR-0048), and a streamed response leaves
  nothing to sign, expire or delete. A worker job with a signed URL replaces this when exports outgrow a
  request (ANA-08 in Phase 5: leads, results, meetings).
- **Audit:** `contacts.exported` with the row count, the filter **names** (a search term can be a person's
  name) and the sort.

## Consequences
- Members can curate records but cannot remove them. An Admin can always restore within 30 days.
- Every manual change has a dated source, so a data-subject request can say where each field came from.
- Exports leave no files behind, but a very large export holds one API request open. 50,000 rows take a few
  seconds; the job-based export takes over in Phase 5.
- **Not built yet:**
  - verify and enrich (P2.6+);
  - enroll (Phase 3);
  - suppress from the grid (CMP-01);
  - bulk actions over "all matching the filter".

  They show as `ComingSoon` with their phase.
