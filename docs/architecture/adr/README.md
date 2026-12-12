# Architecture Decision Records

Format: lightweight MADR (Context → Decision → Alternatives → Consequences → Verification). Every ADR starts as **Proposed**. On review each becomes **Accepted**, **Rejected** or **Amended**. A later change creates a new ADR that **supersedes** the old one. ADRs are never edited after acceptance (except status and links).

| ADR | Title | Status | Maps to |
|-----|-------|--------|---------|
| [0001](ADR-0001-modular-monolith.md) | Modular monolith with `api` and `worker` process roles | Proposed | AD-01 |
| [0002](ADR-0002-monorepo-pnpm-turborepo.md) | Monorepo with pnpm workspaces and Turborepo | Proposed | AD-02 |
| [0003](ADR-0003-nextjs-presentation-layer.md) | Next.js as a presentation layer, same-origin API, no BFF logic | Proposed | AD-03 |
| [0004](ADR-0004-rest-zod-contracts.md) | REST with shared Zod contracts and generated OpenAPI | Proposed | AD-04 |
| [0005](ADR-0005-postgres-source-of-truth.md) | PostgreSQL as source of truth, DB-first jobs with reconcilers | Proposed | AD-05 |
| [0006](ADR-0006-shared-schema-multitenancy.md) | Shared-schema multi-tenancy (workspace_id, composite FKs, RLS later) | Proposed | AD-06, AD-16 |
| [0007](ADR-0007-opaque-server-sessions.md) | Opaque server-side sessions instead of JWTs | Proposed | AD-07 |
| [0008](ADR-0008-customer-mailboxes-only.md) | Outreach only via customer mailboxes. SMTP/IMAP + Microsoft first | Proposed | AD-08, AD-20 |
| [0009](ADR-0009-provider-independent-ai-gateway.md) | Provider-independent AI gateway with task-tier routing | Accepted | AD-09 |
| [0010](ADR-0010-bounded-ai-workflows.md) | Bounded AI workflows with deterministic checks and action gates | Accepted | AD-10 |
| [0011](ADR-0011-byok-data-and-provenance.md) | BYOK prospect data with provenance recording | Proposed | AD-11 |
| [0012](ADR-0012-single-vps-docker-compose.md) | Single-VPS Docker Compose deployment with on-demand staging | Proposed | AD-12, AD-21 |
| [0013](ADR-0013-compliance-enforcement-points.md) | Compliance enforced at import, enrollment and send. Country policy | Proposed | AD-13, AD-22 |
| [0014](ADR-0014-polling-inbox-sync.md) | Polling-based inbox sync | Proposed | AD-14 |
| [0015](ADR-0015-tracking-off-links-domain.md) | Tracking off by default. Separate links domain | Proposed | AD-15 |
| [0016](ADR-0016-workspace-roles-rbac.md) | Three workspace roles with permission-based RBAC | Proposed | AD-17 |
| [0017](ADR-0017-campaign-launch-approval.md) | Campaign launch approval workflow | Proposed | AD-18 |
| [0018](ADR-0018-credit-ledger.md) | Credit ledger: grants, reservations, millicredits | Accepted | AD-19 |
| [0019](ADR-0019-hosted-checkout-payment-port.md) | Hosted checkout behind a `PaymentProvider` port | Proposed | AD-19 |
| [0020](ADR-0020-uuidv7-keys.md) | UUIDv7 primary keys | Proposed | — |
| [0021](ADR-0021-field-level-encryption.md) | Application-level field encryption with versioned keys | Accepted | — |
| [0022](ADR-0022-safefetch-egress-control.md) | SafeFetch as the only egress path for user-influenced URLs | Accepted | — |
| [0023](ADR-0023-exactly-once-sending.md) | Exactly-once sending via deterministic Message-ID and DB constraints | Accepted (implemented by 0060) | 0060 (in part) |
| [0024](ADR-0024-hmac-unsubscribe-tokens.md) | Stateless HMAC unsubscribe tokens with RFC 8058 | Accepted | — |
| [0025](ADR-0025-postgres-analytics-rollups.md) | Analytics from an event table and rollups in PostgreSQL | Proposed | — |
| [0026](ADR-0026-hosted-observability.md) | Hosted free-tier observability with low-cardinality metrics | Proposed | AD-23 |
| [0027](ADR-0027-backups-pitr.md) | Immutable encrypted backups. PITR in V1 | Proposed | — |
| [0028](ADR-0028-polling-first-realtime.md) | Polling first for realtime UI, SSE later | Proposed | — |
| [0029](ADR-0029-low-cost-supporting-services.md) | Low-cost supporting services | Proposed | AD-23 |
| [0030](ADR-0030-csv-only-uploads.md) | CSV-only uploads, streamed to private storage | Accepted (amended by 0048) | — |
| [0031](ADR-0031-prompt-registry-and-evals.md) | Prompts versioned in code with eval gates | Accepted | — |
| [0032](ADR-0032-repository-layout-apps-and-core.md) | Separate api and worker apps with a backend core package (amends 0001/0002 layout) | Accepted | — |
| [0033](ADR-0033-schema-v1-entities.md) | Schema v1 entities, code-synced catalog tables, tenant-safe delete policies | Accepted | — |
| [0034](ADR-0034-auth-implementation-and-read-only-role.md) | Authentication implementation choices and the READ_ONLY workspace role (amends 0016) | Accepted | — |
| [0035](ADR-0035-dashboard-ui-and-read-models.md) | Dashboard UI, read-only data endpoints and the admin shell | Accepted | — |
| [0036](ADR-0036-project-scoped-navigation.md) | Project-scoped navigation and dashboard (Explee-style) | Accepted | — |
| [0037](ADR-0037-ai-gateway-implementation.md) | AI gateway implementation choices (P0.2) | Accepted | — |
| [0038](ADR-0038-workspace-lifecycle-implementation.md) | Workspace lifecycle, purge path, reconcilers and the Bull Board guard (P0.4) | Accepted | — |
| [0039](ADR-0039-quality-gates.md) | Quality gates: boundaries, ownership, Renovate, gitleaks, OpenAPI, Playwright (P0.5) | Accepted | — |
| [0040](ADR-0040-production-operations.md) | Production operations: bootstrap, staging, release pipeline, observability, backups (P0.6) | Accepted | — |
| [0041](ADR-0041-website-analyst.md) | Website Analyst: crawl, extract, progress, credits stub and golden set (P1.1) | Accepted | — |
| [0042](ADR-0042-icp-strategist.md) | ICP Strategist: generations, lineages, versioning, taxonomy, all-country targeting (P1.3) | Accepted | — |
| [0043](ADR-0043-guided-onboarding.md) | Guided onboarding, one-time milestones and checklist dismissal (P1.4) | Accepted | — |
| [0044](ADR-0044-provider-framework.md) | Provider framework, credential vault and BYOK connections (P2.1) | Accepted | — |
| [0045](ADR-0045-output-check-repair.md) | One repair attempt for invented page citations (AIC-OUT-03) | Accepted | — |
| [0046](ADR-0046-credit-ledger-implementation.md) | Credit ledger implementation: reserve, settle, release, trial grant, notices (P2.2) | Accepted | — |
| [0047](ADR-0047-discovery-implementation.md) | Discovery: search planner, Hunter adapter, runs with live counters, cancel and provenance (P2.3) | Accepted | — |
| [0048](ADR-0048-csv-import-implementation.md) | CSV import: storage port, streamed upload, mapping, attestation, batched admission, error report (P2.4) | Accepted | — |
| [0049](ADR-0049-records-management.md) | Records: grid filters and sorts, bulk actions, manual add and edit with provenance, soft delete with 30-day restore, streamed contacts export (P2.5) | Accepted | — |
| [0050](ADR-0050-enrichment-verification.md) | Enrichment and verification: MillionVerifier single checks with exactly-once charging (60-day freshness), find email and company details with Hunter, manual homepage facts with sourced `research.extract`, pending markers (P2.6) | Accepted | — |
| [0051](ADR-0051-suppression-country-policy.md) | Compliance part 1: suppression list (writer, search, CSV upload, protected reasons, `INVALID_ADDRESS`), the recipient country policy catalog and evaluator, versioned attestations in workspace settings, closed charge gaps (P2.7) | Accepted | — |
| [0052](ADR-0052-lead-scoring.md) | Lead scoring v1: deterministic fit/persona/data-quality scorer with reasons and history, tier override stored as the effective tier, disqualify/requalify, rescore by pending markers on one `score.lead` job, weights per ICP version, automatic research for tiers A/B, Find Leads bulk add to lists (P2.8) | Accepted | — |
| [0053](ADR-0053-smtp-imap-mailboxes.md) | SMTP/IMAP mailboxes: presets, tested connect with field errors, write-only passwords in `provider_connections`, mail host policy, status machine with auto-pause and `mailbox.attention` emails, ramp-up and the high-limit acknowledgement, SPF/DKIM/DMARC/MX checks with fix steps per DNS host, daily checks by reconcilers (P3.1a) | Accepted | — |
| [0054](ADR-0054-oauth-mailboxes.md) | Microsoft 365 (Graph) and Gmail (allow-listed test users) mailboxes through OAuth: least-privilege scopes, signed state cookie with PKCE, token calls through the provider wrapper with HTTP-level fakes, scheduled refresh with a lock and `invalid_grant` → Reconnect needed, same-account reconnect, Gmail revoke, member removal behind the mailboxes module (P3.1b) | Accepted | — |
| [0055](ADR-0055-platform-data-key.md) | Our Hunter key as a fallback when a workspace has no data-provider key of its own: `DataProviderAccess` decides BYOK, PLATFORM or none, platform calls through the provider wrapper, 1 credit per contact found (discovery, Find email) or company filled in (Enrich), `discovery_runs.credential_source`, `GET .../integrations/data-source` (owner decision 2026-12-06; amends ADR-0011, ADR-0047, ADR-0050) | Accepted | — |
| [0056](ADR-0056-apollo-default-data-provider.md) | Apollo as a second BYOK data provider (adapter, fake, `provider:check`; real mode after Apollo's written OK; never our fallback), the discovery cost unit (`providerUnit`), and the default data provider: `provider_connections.is_default`, `POST .../integrations/:connectionId/default`, `DataProviderAccess` follows the default (owner decision 2026-12-07; amends ADR-0044, ADR-0047, ADR-0055) | Accepted | — |
| [0057](ADR-0057-campaign-model.md) | Campaign model (P3.2): the `campaigns` module and routes, the campaign and enrollment state machines with their missing transitions, `editableIn` and return to Draft, enrollment skip rules (a draft reserves its leads), lead sources, the default sequence and its validation, schedule, sender weights and capacity-based rotation, Members pick only their own mailboxes (owner decisions 2026-12-07; amends ARCHITECTURE §7.5/§7.6, PRD CAM-01, SECURITY §3.2) | Accepted | — |
| [0058](ADR-0058-copywriter-approval.md) | Copywriter drafts, lint, review queue and launch approval (P3.3): `draft.generate` timing (step 1 on demand, later steps 48 h ahead), keepable lint blocks stored free, lint severities, Members approve drafts only in their own campaigns, launch checks with fix targets, submit/approve/reject with a config hash and no self-approval, out-of-credits generation pause, L0 templates (owner decisions 2026-12-07; amends ARCHITECTURE API catalog and §7.6, 05, 15, DATABASE_DESIGN, SECURITY §3.2, PRD CAM-04/APR-02) | Accepted | — |
| [0059](ADR-0059-dsar-erasure.md) | Data subject requests and the erasure design (CMP-04): `dsar_requests` with a 30-day due date, the erasure port with participants per owning module in one transaction, redaction of kept outreach history, `NoAction` keys kept as a guard plus a coverage map, column-level grants on the event logs, `SuppressionWriter.protect` (R3), objection, the JSON access export, the hash-only erasure journal with `compliance:reapply-erasures` in the worker, requester address retention, R5 indexes (owner decisions 2026-12-08; amends DATABASE_DESIGN §8.3, 13-backup-recovery, SECURITY §10.3) | Accepted | — |
| [0060](ADR-0060-send-engine.md) | Scheduler and send engine (P3.4, SND-01 to SND-03): the generic `email-engine` with the `OutboundSource` port (campaigns is the first source), SendPolicy SP-01 to SP-13 before every send with an action per block and `last_block_reason`, exactly-once through the recipient lock, a live-message check and `messages_exactly_once_key` with one provider attempt, the minute tick with caps, spacing and recipient windows, the stuck-send, orphan and email-limit-resume reconcilers, `OUTREACH_SENDING` (off in real mode until P3.5) and unconfirmed delivery for Microsoft and Gmail (amends 0023, 06, 07 §3.1) | Accepted | — |
| [0061](ADR-0061-public-site.md) | Public website and `/app` entry: the `(marketing)` route group (landing, pricing, about, contact via `mailto:`, privacy, terms with acceptable use, security), indexed in production only; the plan catalog moved to `@lga/contracts` (core re-exports it); post-sign-in landings move from `/` to `/app`; reserved workspace slugs; CSS-only motion with reduced-motion and pause controls (owner decisions 2026-12-10; amends 10-billing §2, 01-frontend, ADR-0033) | Accepted | — |
| [0062](ADR-0062-compliance-sending.md) | Compliance part 2 (P3.5, SND-05 to SND-07, SA-02, SA-03): the API-rendered `/u/:token` page (GET confirms, POST applies; header one-click per RFC 8058) with opt-out participants, the bounce processor (synchronous 5xx and the DSN hook for P3.6, one soft-bounce retry) and the campaign auto-pause (>3% of the last 100 from 20 sends, or 4 hard bounces), Pause/Resume/Stop with resume checks, `kill_switches` (sending, AI, provider) set through the worker CLI, standing effects (SUSPENDED pauses, RESTRICTED halves caps) and the daily WARNING auto-flag (owner decisions 2026-12-11; amends 0057, 0059, 0060) | Accepted | — |
| [0063](ADR-0063-inbox-sync.md) | Inbox sync, reply detection and campaign progress (P3.6, SND-04, SND-08): sync in `email-engine` with reading in `mailboxes` (`MailboxReader`; IMAP UIDs, Graph delta, Gmail history; raw MIME everywhere), the `inbox` queue with a minute dispatcher and per-mailbox backoff (no `inbox.process-message` job), deterministic typing (bounce, mailto unsubscribe, out-of-office in five languages with a clamped return date, auto-reply, reply), thread matching rules 1–5, a reply stops all of the contact's live leads, out-of-office pause and tick resume, DSNs into the bounce processor, SP-04 counting replies only, per-step progress and upcoming sends (owner decisions 2026-12-12; amends 06, ARCHITECTURE §5, DATABASE_DESIGN, 0060) | Accepted | — |
