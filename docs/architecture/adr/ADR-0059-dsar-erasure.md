# ADR-0059: Data subject requests and the erasure design

- **Status:** Accepted · **Date:** 2026-12-08
- **Implements:** PRD CMP-04 (access, deletion and objection requests, 30-day due date); Gate 2
  risks R1 (CMP-04 unscheduled), R2 (outreach tables block the §8.3 erasure), R3 (no suppression
  upsert) and R5 (missing foreign-key indexes); roadmap "DSAR before P3.4".
- **Amends:** DATABASE_DESIGN §8.3 (erasure as implemented) and `dsar_requests` (no `RECTIFICATION`,
  no `export_file_id`), `messages.from_email` (nullable); 13-backup-recovery §5/§7 and
  `infra/runbooks/restore.md` (the erasure journal and the worker CLI, not `api dist/cli.js`);
  SECURITY §10.3 (public request form deferred, requester address retention); ARCHITECTURE API
  catalog (Compliance row).
- **Owner decisions (2026-12-08):**
  1. **Restore re-apply uses a local journal.** Every completed erasure appends a hash-only line to a
     journal file on the server volume, outside the database. `compliance:reapply-erasures --since`
     erases those people again after a restore. An offsite (B2) copy of the journal comes later.
  2. **Requester address retention.** An erasure clears the encrypted address on the request in the
     same transaction. Access and objection requests keep it for 30 days after they close. The hash,
     type, dates, status and handler are kept.
  3. **In-app requests only.** Owners and Admins log requests that reached them. The public request
     form with cross-workspace matching (SECURITY §10.3) is deferred.

## Context
The suppression list (ADR-0051) already treats `ERASURE_REQUEST` and `OBJECTION` as protected reasons
and searches hash-only rows, but nothing created them. DATABASE_DESIGN §8.3 describes an erasure that
the schema could not perform: `messages`, `message_events`, `meetings`, `unsubscribes` and
`campaign_recipients` point at contacts with `NoAction` foreign keys, and `messages.from_email` was
NOT NULL. Restoring a backup would bring erased people back, and the docs' answer (re-apply from the
DSAR log) fails because the log is restored from the same backup.

## Decision

### 1. Requests (CMP-04 AC1, AC3)
- `dsar_requests` (owner `compliance`, tenant scope): type `ACCESS | ERASURE | OBJECTION` (the PRD
  types; correcting a record is the existing contact edit, so `RECTIFICATION` is dropped), status
  `RECEIVED → VERIFYING → IN_PROGRESS → COMPLETED | REJECTED` (pure `dsarTransition`), the address as
  an HMAC hash (the suppression pepper) plus a `FieldCrypto` copy (AAD = workspace + id +
  `requester_email_encrypted`), `received_at` (now, or up to 30 days back for requests that came by
  email), `due_at = received_at + 30 days`, the handlers, `exported_at`, `result` (counts only),
  `notes` (≤ 2,000, no personal data), `journaled_at`, `address_cleared_at`.
- One open request per address and type (partial unique index; 409 `DSAR_ALREADY_OPEN`).
- Routes under `workspaces/:workspaceId/dsar-requests`, all `compliance.manage` (Owner, Admin):
  list (open by due date, or completed / rejected / all), create (Idempotency-Key), detail (with a
  preview of counts while open), notes (If-Match), wait-for-identity, confirm-identity
  (`{confirmed: true}`), export, complete (If-Match, Idempotency-Key), reject (`{reason}`).
- **Export and complete need a recent re-auth for every type.** The plan only asked it for erasure;
  a route-level check is simpler, and an access completion follows a re-authenticated export anyway.
- Audit actions `dsar.received`, `dsar.updated`, `dsar.status_changed`, `dsar.exported`,
  `dsar.completed` (type and counts), `dsar.rejected`, `dsar.erasure_reapplied`: ids, types and
  counts, never the address.

### 2. Erasure (AC2 deletion)
Compliance owns a port: `ErasureParticipant { key, order, models, erase(tx, subject), onObjection? }`
and the `ERASURE_PARTICIPANTS` token. Each owning module implements it; `ComplianceModule` (in
`modules.ts`, shared by api and worker) assembles the list like `RECONCILERS`, so compliance imports
no module that imports compliance. `ErasureService` takes a transaction advisory lock on
(workspace, hash), resolves the person's contacts (by `email_normalized`, soft-deleted ones included)
and runs the participants in order inside one tenant transaction:

| Order | Participant (module) | What it does |
|---|---|---|
| 10 | outreach-history (compliance, `ownership-exempt`) | Messages: contact, recipient and draft links, addresses, subject, snippet, bodies and error cleared; direction, status, step and timestamps kept. Conversations: contact and subject. Message events: contact, recipient, metadata. Meetings: contact, lead, notes, URL. Reply classifications: summary, extracted data |
| 15 | compliance | Unsubscribes detached (hash kept); `SuppressionWriter.protect(ERASURE_REQUEST)` |
| 20 | campaigns | `ai_runs` payloads of the person's drafts cleared; a Pending approval or Scheduled campaign returns to Draft; enrollments deleted (drafts cascade) |
| 30 | verification | `email_verifications` of the contacts and unlinked rows with the address deleted |
| 40 | prospecting | Contacts hard-deleted; leads, scores, activities, list memberships and provenance cascade. Companies and `data_sources` stay (no personal data) |

The outreach-history participant moves to email-engine, inbox and meetings when those modules exist.

- **Foreign keys stay `NoAction`** on purpose: participants null the links on rows they keep. A
  table added later and forgotten makes the erasure fail and roll back instead of keeping or
  silently deleting data. `SetNull` is not an option on composite keys (it would null
  `workspace_id`).
- **Event logs stay append-only.** `message_events` and `unsubscribes` have no UPDATE for the app
  role (core schema migration). A second migration grants UPDATE on the link and payload columns
  only (`message_events.contact_id, recipient_id, metadata`; `unsubscribes.contact_id`); the facts
  stay immutable.
- **Coverage guard.** `ERASURE_COVERAGE` classifies every Prisma model (`erased`, `cascade`,
  `redacted`, `hash-only`, `retention`, `none`) with `satisfies Record<Prisma.ModelName, …>`, so a
  new model fails the typecheck until someone decides. A test checks that every erased, cascade or
  redacted model has a participant and that participants list only those models.
- **R3.** `SuppressionWriter.protect` inserts or upgrades (`ERASURE_REQUEST` > `OBJECTION` > other
  reasons, never downgraded); for an erasure it also clears `email_normalized` and `note`. P3.4
  unsubscribes will use it.
- The request's encrypted address is cleared in the same transaction (decision 2).

### 3. Objection (AC2 objection)
`protect(OBJECTION)` (the address stays readable), then each participant's `onObjection`: campaigns
stop pending, active and paused enrollments (`stop_reason = 'objection'`), supersede their live
drafts and return submitted or scheduled campaigns to Draft. The data stays.

### 4. Access (AC2 access)
`DsarExportQueries` (a compliance read model; cross-table reads are allowed, ADR-0035) builds one
JSON document (`lga.dsar-export` v1): contacts with sources (provider, lawful basis, date, import
description), leads (ICP, tier, stage, latest score reasons, lists), enrollments with drafts,
meetings, messages, verification results, suppression and unsubscribes. It is returned as an
attachment with `no-store`; nothing is stored (no `export_file_id`). 10 exports per workspace per
hour. Completing an access request requires the export to have been downloaded.

### 5. Restore re-apply (decision 1)
- After an erasure commits, one line `{v, workspaceId, emailHash (hex), requestId, completedAt}` is
  appended to `system/erasure-journal/YYYY-MM.jsonl` through `FileStorage` (a guarded system key) and
  `journaled_at` is set. The `erasure-journal-pending` reconciler writes lines that were missed.
- `node dist/cli.js compliance:reapply-erasures --since <backup time> [--until] [--workspace]` runs
  in the **worker** container (a Nest context without processors). For each distinct (workspace,
  hash) it resolves contacts by hashing every contact and verification address of the workspace,
  runs `ErasureService.erase` as SYSTEM and audits `dsar.erasure_reapplied`. Purged workspaces are
  skipped. Re-running is idempotent.

### 6. Retention (decision 2)
`dsar-address-purge` clears the encrypted address of requests closed (completed or rejected) more
than 30 days ago. The rest of the row is kept as the record of the request.

### 7. Indexes (R5)
`(workspace_id, contact_id)` on `email_verifications`, `campaign_recipients`, `conversations`,
`messages`, `message_events`, `meetings`, `unsubscribes`; `(workspace_id, lead_id)` on
`campaign_recipients` and `meetings`; `(workspace_id, recipient_id)` on `message_drafts` and
`message_events`; `(workspace_id, message_id)` on `message_events` and `unsubscribes`.

## Not in scope
The public request form; due-date reminder emails (the list sorts by due date with due-soon and
overdue badges); deletion calls to providers (§8.3 step 6; recorded by hand in the notes, none of our
providers holds the person's data for us); the offsite journal copy; GATE-2 C4 (contacts with
outreach history kept forever) becomes a follow-up now that redaction exists.

## Consequences
- An erasure is one transaction across five modules; a missing participant fails loudly.
- Campaign aggregates stay correct after an erasure (messages and events are kept, detached).
- After a restore, the operator must run the CLI with the backup's timestamp (runbook step).
