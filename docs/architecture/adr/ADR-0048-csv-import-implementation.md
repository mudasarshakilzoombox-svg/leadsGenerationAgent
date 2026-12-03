# ADR-0048: CSV import implementation (P2.4)

- **Status:** Accepted · **Date:** 2026-12-03
- **Implements:** PRD DISC-04, ADR-0030 (as amended here), SECURITY §7.4, TM-08, 06-background-jobs
  `import.process`
- **Owner decisions (2026-12-03):**
  1. Files live on a private server volume behind a storage port.
  2. Retention: the original CSV is deleted when the import ends; uploads never started are deleted after
     24 h; error reports are kept 30 days.
  3. An optional ICP picker creates leads.
  4. Webmail addresses are skipped.

## Context
Customers bring their own lists. No file storage, multipart endpoint, CSV parser or import job existed.
The schema has `import_batches` (ADR-0033) with the attestation columns NOT NULL, which rules out an
upload-then-attest flow. DATABASE_DESIGN describes `imports` plus a `file_objects` table, but neither
exists.

## Decision

### 1. File storage
- **Port:** `FileStorage` in `platform/files`: `put` (streamed, hashed, size-capped, atomic `.part` → rename),
  `append`, `get`, `exists`, `delete`, `deletePrefix`.
- **Adapter:** `LocalFileStorage` on `FILE_STORAGE_DIR`.
  - In compose this is the private `files` volume, mounted on api and worker only. Their root filesystems
    stay read-only.
  - Locally it defaults to `<repo>/.data/files`, which is git-ignored.
- **Keys:** only `ws/{workspaceId}/{imports|reports}/{uuid}.csv`, checked by a regex and kept under the root.
  The uploaded file name is display text only.
- **Workspace purge** deletes the `ws/{id}/` prefix.
- An S3/B2 adapter can replace this later without changing callers; it would need a multipart `append` for
  reports.

### 2. Upload and validation
- **Request:** `POST /workspaces/:id/imports`, multipart, parsed with busboy: one file, 20 MB.
- **nginx:** a dedicated location for this route with `client_max_body_size 21m` and
  `proxy_request_buffering off`.
- **Checks:**
  - `.csv` extension;
  - a 4 KB sniff: no NUL bytes or binary signatures; UTF-8 (BOM allowed), otherwise windows-1252;
  - then one streaming `csv-parse` pass enforcing TM-08: ≤ 50,000 rows, ≤ 200 columns, ≤ 1 MB per row,
    ≤ 10,000 characters per field, and a unique, non-empty header.
- **Rejection:** the file is deleted and the API returns 422 with a reason (and the line number when known),
  or 413 for the size.
- **Success:** the batch is created as `MAPPING` with the columns, an auto-detected mapping and the encoding.
- **Preview:** the 20 preview rows are parsed on demand and never stored.

### 3. Schema as implemented (`import_batches`, migration `20261204100000_csv_import`)
- **Attestation:** `lawful_basis`, `source_description`, `attested_by_user_id` and `attested_at` become
  nullable while mapping. A CHECK requires all four from `QUEUED` on.
- **New columns:**
  - `encoding`, `columns`, `icp_id`, `data_source_id`;
  - `rows_processed`, the resume cursor;
  - `rows_duplicate`, `rows_suppressed`;
  - `error_code`, `error_message`, `recoveries`.
- **Status:** a new `EXPIRED`.
- **Indexes:**
  - one QUEUED/PROCESSING import per workspace (partial unique);
  - `(status, updated_at)`.
- **Leads:** `leads.import_batch_id` supports "View leads".
- **No `file_objects` table:** the file key, hash and size stay inline; the error report uses
  `error_report_key`.

### 4. Start
- `POST /imports/:id/start` takes `{mapping, lawfulBasis, sourceDescription (10–300), icpId?}` with an
  Idempotency-Key. It is blocked without the attestation (DISC-04 AC2).
- **Checks:**
  - the stored-contact pre-check (402);
  - one active import per workspace;
  - the ICP, if given, must be ACTIVE.
- **Writes:**
  - the batch's `data_sources` row (`CSV_IMPORT`, `csv_import`, the chosen lawful basis);
  - an audit entry `import.started` with the attestation.
- The job is enqueued after commit.
- **Lawful basis options:** `LEGITIMATE_INTEREST`, `CONSENT` and `CUSTOMER_PROVIDED`.
  **`CUSTOMER_PROVIDED` is not a GDPR Art. 6 basis by name and needs counsel review (PRD §12)**.

### 5. Import runner
- **Queue:** `import.process` on the `discovery` queue (06 §2). It shares the per-workspace fairness lease, so
  an import and a discovery in one workspace run one after the other. 4 attempts, then the reconciler.
- **Streaming:** the stored file is streamed in batches of 250 data rows.
- **Per row:**
  - `failed`: missing email and name, a malformed email, or a field that is too long;
  - `skipped`: a webmail address (owner decision; business contacts only), a company marked
    EXCLUDED/DO_NOT_CONTACT, or past the stored-contact limit;
  - `suppressed`: the address hash or its domain is on the suppression list (CMP-01 AC2: at import);
  - otherwise admitted as `imported`, `updated` or `duplicate`.
- **Admission:** the batched `admitBatch` in `prospecting/application/contact-admission.ts`, the same
  rules as discovery's `admitContact`:
  - companies are upserted by domain (from the website column, else a business email);
  - contacts are matched by email, else by name at the same company, and inside the batch too;
  - a match only gets its **blank** fields filled ("updated"); values are never overwritten. A full name
    derived from first + last is not new information;
  - new contacts are created with the attested lawful basis and `source IMPORT`;
  - a lead is created when an ICP was chosen;
  - field provenance covers every stored value (new and filled).
  - A handful of queries per batch keep a 10,000-row file to about a minute locally.
- **Atomic progress:** counters and `rows_processed` advance in the same transaction as the rows, with
  compare-and-set. A redelivered job resumes exactly after the last committed batch.
- **Error report:** rows that are not imported are appended per batch (row number and reason only, no
  contact data, cells formula-escaped). At the end the report is deduped by row and sorted.
- **At the end:** the original CSV is deleted and `import_batch.finished` is emitted.
- **Contact limit:** reaching it does not stop the run; remaining new rows are reported as "plan contact
  limit reached" and the import ends COMPLETED with `CONTACT_LIMIT`.

### 6. Error report download
- `GET /imports/:id/error-report` is a same-origin GET after a tenant-scoped lookup, needing
  `prospects.import`.
- **Headers:** `attachment`, `text/csv`, `nosniff`, `no-store`.
- This replaces the signed URL of ADR-0030, because there is no object store. The report holds no contact
  data, so it is not a contact export (`contacts.export` is not needed).

### 7. Reconcilers
- `import-stuck`: re-enqueue up to 3 times, then FAILED `STUCK`.
- `import-files-purge`: drafts older than 24 h become `EXPIRED` and their file is deleted; reports are
  deleted 30 days after the import ended.

### 8. Web
- `/find-leads/import`:
  - a drop zone with upload progress and a template download;
  - the mapping per column with the 20-row preview, plus "Best on desktop" with "Continue anyway" under
    640 px;
  - the lawful basis, the source description and the optional ICP.
- `/find-leads/imports/[id]`: live counters, the summary (AC4), the error report, "View leads" or "View
  contacts", and `LimitReachedPanel`.
- "Recent imports" on Find Leads.

## Alternatives considered
- **A B2/S3 bucket now:** new setup and a dependency for files that live minutes. Deferred (owner).
- **A `file_objects` table:** the extra indirection buys nothing with one file kind per batch; it can come
  with exports.
- **Per-row admission:** too slow (5+ minutes for 10,000 rows).
- **Stopping at the contact limit:** matches still deserve their updates and leads, so the run
  continues and reports the new rows it could not add.

## Consequences
- The files volume is local to the VPS. It is not backed up: originals are transient and reports expire.
- Erasure (DSAR) needs no file handling: originals are gone after the import, and reports carry no contact
  data.
- ADR-0030 is Accepted as amended: a server volume instead of object storage, and a same-origin download
  instead of a signed URL.

## Verification
- **Unit:** sniffing and encodings, mapping detection and validation, row rules, website → domain,
  country → ISO-2, formula escaping, storage key and path safety, the CSV reader limits.
- **Core integration:** 10,000 rows with exact counters and 100% provenance; dedupe and fill-blanks;
  suppression; webmail; invalid rows and the report; the contact limit; resume after a crash; reconcilers.
- **API integration:** upload checks (BOM, windows-1252, binary, malformed, 50,001 rows, > 20 MB); mapping;
  attestation required; 402; roles; idempotency; cross-tenant 404 on every route.
- **Worker integration:** an import through the queue.
- **E2E:** upload → map → attest → summary → report.
