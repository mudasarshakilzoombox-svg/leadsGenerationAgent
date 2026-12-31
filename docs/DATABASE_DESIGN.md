# Database Design

> Status: **Proposed. Awaiting approval.** Synced with PRD v2.0 on 2026-11-26 (workspaces, three roles, launch approvals, credit ledger).
> Engine: **PostgreSQL 18** (17 acceptable). ORM: **Prisma 7** with the `pg` driver adapter (schema and migrations in `packages/core/prisma/`, client generated into `packages/core/src/generated/`). Split into multiple schema files as domains grow.
> Related: [ARCHITECTURE.md](ARCHITECTURE.md) §6 (table ownership per module) · [SECURITY.md](SECURITY.md) (encryption, retention, erasure)
>
> **Implementation status (2026-11-26): schema v1 is implemented.** [`packages/core/prisma/schema.prisma`](../packages/core/prisma/schema.prisma) is now authoritative for table and column names. [ADR-0033](architecture/adr/ADR-0033-schema-v1-entities.md) records how it differs from this document:
> - Renamed tables (below).
> - `plans` and `roles` catalog tables synced from code.
> - `background_jobs`.
> - `data_sources` + `field_provenance` instead of `data_provenance`.
> - NO ACTION instead of RESTRICT and SET NULL on tenant references.
>
> The table specifications in §5 still describe columns and intent.
>
> | Implemented | Design name in this document |
> |-------------|------------------------------|
> | `workspace_members` | `memberships` |
> | `verification_tokens`, `password_resets` | `user_tokens` |
> | `usage_ledger` | `usage_records` |
> | `website_analyses` | `analysis_runs` |
> | `target_segments` | `icp_personas` |
> | `campaign_recipients` | `campaign_enrollments` |
> | `conversations` / `messages` / `message_events` | `email_threads` / `email_messages` / `email_events` |
> | `inbox_connections` | `mailboxes` |
> | `provider_connections` | `integration_connections` |
> | `import_batches` | `imports` |
> | `data_sources` + `field_provenance` | `data_provenance` |

---

## 1. Principles

1. **PostgreSQL is the single source of truth.** All business and workflow state lives here, including campaign progress, job status and credit reservations. Valkey holds nothing that cannot be rebuilt.
2. **Shared schema, tenant column.** Every tenant-owned table has `workspace_id uuid NOT NULL`, and it is the leading column of most composite indexes.
3. **One owner per table.** Only the owning module writes to a table (see the "owner" labels below and ARCHITECTURE.md §6.1).
4. **Relational core, JSONB at the edges.** Entities and relationships the system filters or joins on are columns. Semi-structured, AI-produced or provider-specific data (firmographic filter sets, score breakdowns, raw provider fields) goes in JSONB, validated by Zod schemas in `packages/contracts` and carrying a `schemaVersion`.
5. **Minimize personal data.** Store only what outreach needs. No personal phone numbers, home addresses or social profiles beyond a professional profile URL. Raw provider payloads are trimmed.
6. **Erasure must be possible.** Every table holding personal data is reachable from `contacts` or `email_normalized`, so a DSAR erasure can find and remove it (§8.3).

---

## 2. Conventions

| Item | Convention |
|------|-----------|
| Table names | `snake_case`, plural (`campaign_enrollments`). Prisma models are PascalCase singular with `@@map`. |
| Column names | `snake_case` in DB and `camelCase` in Prisma via `@map`. |
| Primary keys | `id uuid` UUIDv7 (time-ordered, index-friendly) via Prisma `@default(uuid(7))`. Join tables use composite PKs. |
| Foreign keys | Always declared. `ON DELETE` is chosen explicitly per relation: `CASCADE` for owned children, `RESTRICT` for references, `SET NULL` for optional links. |
| **Tenant-safe foreign keys** | Every tenant table has `UNIQUE (workspace_id, id)`, and every tenant-to-tenant FK is **composite** `(workspace_id, <fk>) → parent (workspace_id, id)`, which makes cross-tenant references impossible at the DB level ([architecture/09](architecture/09-multi-tenancy.md) §4.1) |
| **Optimistic locking** | `row_version int NOT NULL DEFAULT 1` on editable aggregates: `workspaces`, `business_profiles`, `icps`, `campaigns`, `campaign_steps`, `message_drafts`, and since P2.5 `companies` and `contacts` (ADR-0049). Exposed as `ETag`, required via `If-Match` ([architecture/03](architecture/03-api.md) §7) |
| Timestamps | `timestamptz(3)`. Every table has `created_at` and mutable tables have `updated_at`. All values are UTC. |
| Soft delete | `deleted_at timestamptz NULL` only on user-facing aggregates (`workspaces`, `business_profiles`, `companies`, `contacts`, `campaigns`). Unique indexes are partial: `WHERE deleted_at IS NULL`. Erasure is always a hard delete. |
| Enums | PostgreSQL enums (Prisma `enum`) for stable state machines. Free-form categories use `text` with Zod validation. |
| Emails | `email` (as provided) plus `email_normalized` (trimmed, lower-cased) used for uniqueness and joins. |
| Hashes | `email_hash` = HMAC-SHA256(normalized email, `EMAIL_HASH_PEPPER`). Used where the address itself must not be retained (suppression after erasure). |
| Money and cost | `bigint` micro-units (`cost_micros`, 1 USD = 1,000,000) for AI and provider costs. Integer cents for billing amounts. |
| Countries | ISO-3166-1 alpha-2 `char(2)`. |
| Encrypted fields | `bytea`, AES-256-GCM, with a `key_version int` column alongside (see SECURITY.md §5). |
| Extensions | `pg_trgm` (fuzzy search), `btree_gin`. `pgvector` is reserved for later semantic matching. |

---

## 3. Schema Domains

| Domain | Tables | Owner module(s) |
|--------|--------|-----------------|
| Identity and tenancy | `users`, `auth_identities`, `sessions`, `user_tokens`, `mfa_factors`, `workspaces`, `memberships`, `invitations`, `audit_logs` | identity, tenancy, audit |
| Business understanding | `business_profiles`, `analysis_runs`, `crawled_pages`, `offerings`, `icps`, `icp_personas` | business-profile, icp |
| Prospecting and leads | `discovery_runs`, `companies`, `contacts`, `data_provenance`, `imports`, `research_facts`, `email_verifications`, `leads`, `lead_lists`, `lead_list_members` | prospecting, enrichment, verification, scoring |
| Outreach | `sending_domains`, `mailboxes`, `campaigns`, `campaign_steps`, `campaign_mailboxes`, `campaign_enrollments`, `message_drafts`, `campaign_approvals` | mailboxes, campaigns |
| Messaging and inbox | `email_threads`, `email_messages`, `email_events`, `reply_classifications`, `tasks` | email-engine, inbox |
| Meetings | `meetings` | meetings |
| Compliance | `suppressions`, `dsar_requests` | compliance |
| Platform | `integration_connections`, `webhook_events`, `file_objects`, `notifications`, `ai_runs`, `agent_runs`, `subscriptions`, `credit_grants`, `usage_records` | integrations, files, notifications, ai, billing |
| Analytics | `campaign_daily_stats`, `mailbox_daily_stats`, `analytics_rollup_state` | analytics |

---

## 4. Entity-Relationship Diagrams

### 4.1 Identity and tenancy

```mermaid
erDiagram
    USERS ||--o{ AUTH_IDENTITIES : "signs in with"
    USERS ||--o{ SESSIONS : "has"
    USERS ||--o{ MFA_FACTORS : "has"
    USERS ||--o{ MEMBERSHIPS : "belongs via"
    WORKSPACES ||--o{ MEMBERSHIPS : "has"
    WORKSPACES ||--o{ INVITATIONS : "issues"
    WORKSPACES ||--o{ AUDIT_LOGS : "records"
    WORKSPACES ||--o| SUBSCRIPTIONS : "billed by"
    WORKSPACES ||--o{ CREDIT_GRANTS : "holds"
    WORKSPACES ||--o{ USAGE_RECORDS : "consumes"

    USERS {
        uuid id PK
        text email_normalized UK
        text password_hash
        timestamptz email_verified_at
        enum platform_role
    }
    WORKSPACES {
        uuid id PK
        text slug UK
        text plan_key
        enum status
        enum sending_standing
        timestamptz trial_ends_at
        jsonb settings
    }
    CREDIT_GRANTS {
        uuid id PK
        uuid workspace_id FK
        enum source
        bigint remaining_millicredits
        timestamptz expires_at
    }
    MEMBERSHIPS {
        uuid id PK
        uuid workspace_id FK
        uuid user_id FK
        enum role
    }
    SESSIONS {
        uuid id PK
        uuid user_id FK
        bytea token_hash UK
        timestamptz absolute_expires_at
    }
```

### 4.2 Business understanding and ICP

```mermaid
erDiagram
    WORKSPACES ||--o{ BUSINESS_PROFILES : "owns"
    BUSINESS_PROFILES ||--o{ ANALYSIS_RUNS : "analyzed by"
    ANALYSIS_RUNS ||--o{ CRAWLED_PAGES : "fetched"
    BUSINESS_PROFILES ||--o{ OFFERINGS : "sells"
    BUSINESS_PROFILES ||--o{ ICPS : "targets"
    ICPS ||--o{ ICP_PERSONAS : "defines"
    ICPS |o--o| ICPS : "previous version"

    BUSINESS_PROFILES {
        uuid id PK
        uuid workspace_id FK
        text domain
        enum status
        text summary
        jsonb brand_voice
    }
    OFFERINGS {
        uuid id PK
        uuid business_profile_id FK
        enum type
        text name
    }
    ICPS {
        uuid id PK
        uuid business_profile_id FK
        enum status
        int version
        jsonb firmographics
        jsonb scoring_weights
    }
    ICP_PERSONAS {
        uuid id PK
        uuid icp_id FK
        text name
        int priority
    }
```

### 4.3 Prospecting and leads

```mermaid
erDiagram
    ICPS ||--o{ DISCOVERY_RUNS : "searched by"
    COMPANIES ||--o{ CONTACTS : "employs"
    COMPANIES ||--o{ RESEARCH_FACTS : "about"
    CONTACTS ||--o{ EMAIL_VERIFICATIONS : "verified by"
    CONTACTS ||--o{ DATA_PROVENANCE : "sourced from"
    COMPANIES ||--o{ DATA_PROVENANCE : "sourced from"
    CONTACTS ||--o{ LEADS : "qualified as"
    ICPS ||--o{ LEADS : "scores"
    LEAD_LISTS ||--o{ LEAD_LIST_MEMBERS : "contains"
    LEADS ||--o{ LEAD_LIST_MEMBERS : "member of"
    IMPORTS ||--o{ DATA_PROVENANCE : "produced"

    COMPANIES {
        uuid id PK
        uuid workspace_id FK
        text domain
        text name
        int employee_count
        char hq_country
    }
    CONTACTS {
        uuid id PK
        uuid workspace_id FK
        uuid company_id FK
        text email_normalized
        enum email_status
        enum lawful_basis
        enum status
    }
    LEADS {
        uuid id PK
        uuid contact_id FK
        uuid icp_id FK
        int score
        enum tier
        enum stage
        jsonb score_breakdown
    }
    DATA_PROVENANCE {
        uuid id PK
        text entity_type
        uuid entity_id
        text provider
        timestamptz retrieved_at
    }
```

### 4.4 Outreach, messaging and meetings

```mermaid
erDiagram
    SENDING_DOMAINS ||--o{ MAILBOXES : "authenticates"
    INTEGRATION_CONNECTIONS ||--o| MAILBOXES : "credentials for"
    CAMPAIGNS ||--o{ CAMPAIGN_STEPS : "sequence"
    CAMPAIGNS ||--o{ CAMPAIGN_MAILBOXES : "sends from"
    MAILBOXES ||--o{ CAMPAIGN_MAILBOXES : "assigned to"
    CAMPAIGNS ||--o{ CAMPAIGN_ENROLLMENTS : "enrolls"
    CAMPAIGNS ||--o{ CAMPAIGN_APPROVALS : "launch requests"
    LEADS ||--o{ CAMPAIGN_ENROLLMENTS : "enrolled as"
    CAMPAIGN_ENROLLMENTS ||--o{ MESSAGE_DRAFTS : "drafts"
    CAMPAIGN_STEPS ||--o{ MESSAGE_DRAFTS : "for step"
    MAILBOXES ||--o{ EMAIL_THREADS : "contains"
    EMAIL_THREADS ||--o{ EMAIL_MESSAGES : "contains"
    CAMPAIGN_ENROLLMENTS ||--o{ EMAIL_MESSAGES : "produced"
    EMAIL_MESSAGES ||--o| REPLY_CLASSIFICATIONS : "classified as"
    EMAIL_MESSAGES ||--o{ EMAIL_EVENTS : "emits"
    CONTACTS ||--o{ MEETINGS : "attends"
    EMAIL_THREADS ||--o{ MEETINGS : "led to"

    CAMPAIGNS {
        uuid id PK
        uuid icp_id FK
        enum status
        enum autonomy_level
        jsonb send_window
    }
    CAMPAIGN_ENROLLMENTS {
        uuid id PK
        uuid campaign_id FK
        uuid contact_id FK
        uuid mailbox_id FK
        enum status
        int current_step_order
        timestamptz next_action_at
    }
    EMAIL_MESSAGES {
        uuid id PK
        uuid thread_id FK
        enum direction
        enum status
        text rfc_message_id
    }
    MAILBOXES {
        uuid id PK
        enum provider
        text email_address
        enum status
        int daily_limit
    }
```

---

## 5. Table Specifications

Columns `id`, `workspace_id`, `created_at` and `updated_at` are implied on every tenant table unless stated otherwise. "UQ" means unique, and "IDX" means index.

### 5.1 Identity and tenancy

**`users`** (identity, not tenant-scoped)
`email`, `email_normalized` UQ, `name`, `password_hash` NULL (argon2id encoded), `email_verified_at`, `platform_role` enum(`NONE`,`SUPER_ADMIN`), `locale`, `timezone`, `terms_version_accepted`, `terms_accepted_at` (ToS, Privacy and AUP acceptance, PRD AUTH-01), `email_bounced_at` (system mail hard bounce), `last_login_at`, `failed_login_count`, `locked_until`, `deleted_at`.

**`auth_identities`**: `user_id` FK, `provider` enum(`GOOGLE`,`MICROSOFT`), `provider_subject`, `email`. UQ(`provider`,`provider_subject`).

**`sessions`**: `user_id` FK, `token_hash bytea` UQ (SHA-256), `active_workspace_id` NULL, `ip inet`, `user_agent`, `mfa_verified_at`, `reauthenticated_at` (step-up), `impersonator_user_id` NULL, `impersonation_workspace_id` NULL, `impersonation_expires_at` NULL, `impersonation_write_until` NULL ([architecture/08](architecture/08-authentication.md) §10), `last_seen_at`, `idle_expires_at`, `absolute_expires_at`, `revoked_at`. IDX(`user_id`).

**`user_tokens`**: `user_id` FK, `type` enum(`EMAIL_VERIFY`,`PASSWORD_RESET`,`EMAIL_CHANGE`), `token_hash` UQ, `expires_at`, `used_at`. Single use with short TTL (30 min for reset, 24 h for verify).

**`mfa_factors`**: `user_id` FK, `type` enum(`TOTP`), `secret_encrypted bytea`, `key_version`, `recovery_codes_hashed jsonb`, `last_used_step`, `confirmed_at`, `last_used_at`. Hand-written partial unique indexes: one confirmed and one pending factor per user and type (migration `20270102100000_super_admin`, ADR-0071).

**`support_sessions`** (owner `admin`, ADR-0071): `workspace_id` and `admin_user_id` FK (cascade), `admin_session_id` (the sign-in behind it), `token_hash` UQ, `reason`, `started_at`, `expires_at`, `write_until` NULL, `ended_at` NULL, `end_reason` NULL. Partial unique `support_sessions_running_key (admin_user_id) WHERE ended_at IS NULL`. The `sessions.impersonation_*` columns are not used. `usage_ledger.note` holds the reason of a credit removal by Support.

**`workspaces`** (the tenant root, so it has no `workspace_id` column)

| Column | Type | Notes |
|--------|------|-------|
| `name`, `slug` | text | `slug` UQ |
| `legal_name` | text | Used in email footers and invoices |
| `plan_key` | text | `trial`, `starter`, `growth`, `agency`, `enterprise` (definitions in `platform/billing/plans.ts`) |
| `status` | enum `TRIALING`,`ACTIVE`,`PAST_DUE`,`READ_ONLY`,`PENDING_DELETION`,`CLOSED` | Drives what the workspace may do (PRD BIL-01, BIL-05, BIL-06, WS-07) |
| `sending_standing` | enum `GOOD`,`WARNING`,`RESTRICTED`,`SUSPENDED` | Set by abuse rules and Super Admins (PRD SA-02). `SUSPENDED` blocks sending and credit spend |
| `standing_reason` | text | |
| `trial_ends_at` | timestamptz | Trial is 14 days |
| `physical_address` | jsonb | **Required before any launch** (email footer). Shape (`PhysicalAddressSchema`): `{line1, line2?, city, region?, postalCode?, country}` with an ISO alpha-2 country |
| `privacy_notice_url` | text | Required before launch |
| `default_timezone` | text | |
| `settings` | jsonb | `{launchRequiresApproval: true, defaultSendWindow, discoveryConfirmThreshold: 500, autoVerify: true, autoResearch: true (ADR-0052), features, retention, countryPolicyOverrides, complianceAttestations}`. `countryPolicyOverrides.<CC>` = `{policy, attestedByUserId, attestedAt, textVersion}`; `complianceAttestations.IMPLIED_CONSENT_CA_AU` and `.WARNING_COUNTRIES` = `{attestedByUserId, attestedAt, textVersion}` (ADR-0051; written one entry at a time by `WorkspaceSettingsService.setComplianceEntry`, which bumps `row_version`). `defaultSendWindow` = `{days: 1..7[], start: "HH:MM", end: "HH:MM"}`, default Mon–Fri 09:00–17:00 (`WorkspaceSettingsSchema` in contracts) |
| `deletion_requested_at`, `purge_after` | timestamptz | 30-day restorable grace period. Partial index `workspaces_purge_due_idx` WHERE `status = 'PENDING_DELETION'` |
| `status_before_deletion` | `workspace_status` NULL | Status at the deletion request. Restore puts it back (ADR-0038) |
| `deleted_at` | timestamptz | |

**`memberships`**: `user_id` FK, `role` enum(`OWNER`,`ADMIN`,`MEMBER`), `notification_preferences jsonb` (per-type email opt-outs, daily digest on/off). UQ(`workspace_id`,`user_id`). **Partial UQ(`workspace_id`) WHERE `role = 'OWNER'`** guarantees exactly one Owner (ownership transfer swaps roles in one transaction). Since P4.3 (ADR-0067): `digest_sent_on date`, the local day of the last daily digest.

**`invitations`**: `email_normalized`, `role` enum(`ADMIN`,`MEMBER`) (Owner is never invited, only transferred), `token_hash` UQ, `invited_by_user_id`, `expires_at` (7 days), `accepted_at`, `revoked_at`. Pending invitations count toward the plan's seat limit.

**`audit_logs`** (append-only): `workspace_id` NULL (platform events), `actor_type` enum(`USER`,`SYSTEM`,`SUPPORT`,`API_KEY`), `actor_user_id`, `action` (for example `campaign.launched`, `contacts.exported`, `member.role_changed`), `target_type`, `target_id`, `metadata jsonb` (IDs and diffs, **no message bodies or emails**), `ip`, `user_agent`, `request_id`. IDX(`workspace_id`, `created_at DESC`). The app DB role has INSERT/SELECT only.

### 5.2 Business understanding

**`business_profiles`**

| Column | Type | Notes |
|--------|------|-------|
| `name` | text | |
| `website_url`, `domain` | text | `domain` = registrable domain. UQ(`workspace_id`,`domain`) WHERE `deleted_at IS NULL` |
| `status` | enum `DRAFT`,`ANALYZING`,`READY`,`FAILED` | |
| `summary`, `value_proposition` | text | AI-extracted, user-editable |
| `industries_served`, `target_markets` | text[] | |
| `differentiators`, `proof_points` | jsonb | Proof points carry `sourceUrl` |
| `brand_voice` | jsonb | tone, do/don't, banned phrases, signature defaults |
| `last_analyzed_at` | timestamptz | |
| `deleted_at` | timestamptz | |

**`analysis_runs`**: `business_profile_id` FK, `agent_run_id`, `status` enum(`QUEUED`,`CRAWLING`,`EXTRACTING`,`COMPLETED`,`FAILED`,`CANCELED`), `pages_discovered`, `pages_fetched`, `error_code`, `error_message`, `started_at`, `finished_at`. IDX(`status`,`updated_at`) for the reconciler.

> **As implemented (P1.1, ADR-0041):** the table is `website_analyses`, with `agent_run_id`, `source` (`CRAWL`, `PASTED_TEXT`), `credits_milli`, `credit_reservation_id`, `pages` (metadata only), `extraction` (validated output plus unverified markers) and `content_purge_after` (finish + 90 days, partial index `website_analyses_content_purge_idx`). `crawled_pages` exists as designed (plus `hidden_text_found`; no per-row `purge_after`: the analysis's `content_purge_after` applies, partial index `crawled_pages_with_text_idx`). `agent_runs` exists as designed (owner platform/ai), and `ai_runs.agent_run_id` references it. `business_profiles.edited_fields` lists the fields a user edited (BIZ-03 AC2); the tone of voice lives in `brand_voice.tone`.

> **As implemented (P1.2):** `business_profiles.archived_at` (archived profiles are read-only, leave the project switcher and do not count towards the plan limit; partial index `business_profiles_active_idx`). `brand_voice` holds `{ tone: {description, traits}, avoidPhrases: string[], preferredCta, signature }`; `avoidPhrases` is the workspace banned-phrase list of 15 §AIC-OUT-09. Editing an AI offering sets `origin = USER`, so re-analysis never overwrites it.

**`crawled_pages`**: `analysis_run_id` FK, `business_profile_id` FK, `url`, `page_type` enum(`HOME`,`ABOUT`,`PRODUCT`,`SERVICE`,`PRICING`,`CASE_STUDY`,`BLOG`,`CONTACT`,`OTHER`), `title`, `content_text` (clean text, ≤100 KB), `content_hash`, `http_status`, `fetched_at`, `purge_after`. UQ(`analysis_run_id`,`url`).

**`offerings`**: `business_profile_id` FK, `type` enum(`PRODUCT`,`SERVICE`), `name`, `description`, `key_features jsonb`, `use_cases jsonb`, `pricing_notes`, `target_customer_notes`, `source` enum(`AI`,`USER`), `sort_order`, `archived_at`.

**`icps`**

| Column | Type | Notes |
|--------|------|-------|
| `business_profile_id` | uuid FK | |
| `name` | text | |
| `status` | enum `DRAFT`,`ACTIVE`,`ARCHIVED` | |
| `version`, `previous_version_id` | int, uuid FK NULL | Editing an ACTIVE ICP creates a new version, so leads keep the version they were scored against |
| `offering_ids` | uuid[] | Offerings this ICP is for |
| `firmographics` | jsonb | `{industries[], employeeRanges[], revenueRanges[], countries[], regions[], technologies[], keywords[], fundingStages[]}` |
| `exclusions` | jsonb | `{domains[], industries[], countries[], companyIds[]}` |
| `pain_points`, `buying_triggers` | jsonb | |
| `rationale` | text | Why this ICP (AI-generated, shown to the user) |
| `provider_filters` | jsonb | `{ apollo: {...}, pdl: {...} }` mapped filters |
| `scoring_weights` | jsonb | `{fit, persona, dataQuality}` integers that add up to 100; `{}` or invalid means the defaults 50/30/20 (P2.8, ADR-0052). Copied to each new version |
| `created_by` | enum `AI`,`USER` | |
| `activated_at` | timestamptz | |

> **As implemented (P1.3, ADR-0042):** `icps.lineage_id` (the first version's id, filled by a trigger) groups versions; partial uniques `icps_one_active_per_lineage` and `icps_one_draft_successor`. `firmographics.countries` may hold any ISO country (owner decision). `provider_filters` stays `{}` until Phase 2. New table `icp_generations` (status, trigger AUTO/MANUAL, hints, credits and reservation, agent run, created `icp_ids`, errors). `icp_personas` is implemented as `target_segments`.

> **As implemented (P1.4, ADR-0043):** `user_milestones` (owner `onboarding`, tenant): `id`, `workspace_id`, `user_id`, `key` (`milestone_key`: `FIRST_ICP_ACTIVATED`), `seen_at`, `created_at`; unique `(workspace_id, user_id, key)`; FKs to `workspaces` and `users`, both ON DELETE CASCADE. It stores only that a member has seen a milestone; achievement is derived (`min(icps.activated_at)`). *P6.2 (ADR-0072)* adds the keys `FIRST_CAMPAIGN_LAUNCHED` (`min(campaigns.launched_at)`) and `FIRST_MEETING_BOOKED` (first `meetings.created_at`); the migration marks both as seen in workspaces that already had them. `workspaces.settings` gains `websiteUrl` (from signup, prefills the guided setup) and `onboardingDismissedAt` (PRD WS-08 AC2, set by the Owner).

**`icp_personas`**: `icp_id` FK, `name` (for example "Head of Operations"), `title_keywords text[]`, `seniorities text[]`, `departments text[]`, `responsibilities`, `pain_points jsonb`, `goals jsonb`, `messaging_angles jsonb`, `priority`.

### 5.3 Prospecting and leads

**`discovery_runs`**: `icp_id` FK, `persona_ids uuid[]`, `provider`, `status` enum(`PLANNED`,`AWAITING_CONFIRMATION`,`QUEUED`,`RUNNING`,`COMPLETED`,`FAILED`,`CANCELED`), `query_plan jsonb`, `estimated_credits`, `credits_used`, `results_found`, `results_new`, `results_duplicate`, `results_suppressed`, `idempotency_key` UQ, `created_by_user_id`, `agent_run_id`, `started_at`, `finished_at`, `error_code`.
  *As implemented (P2.3, ADR-0047, migration `20261203100000_discovery`):* adds `business_profile_id`, `provider_connection_id` (no FK), `estimate jsonb`, `estimate_error jsonb`, `requires_confirmation`, `confirmed_at`, `candidates jsonb` (companies fixed at start, for resume), `data_source_id`, `companies_total`, `companies_processed`, `results_excluded`, `cancel_requested_at`, `recoveries`, `error_message`, `row_version`. No `estimated_credits`/`credits_used`/`agent_run_id`/`idempotency_key` (discovery spends 0 platform credits; no AI step yet). Partial unique `discovery_runs_one_active_per_icp` (QUEUED/RUNNING). *ADR-0055 (migration `20261209100000_platform_data_key`):* `credential_source` enum `data_credential_source` (`BYOK`, `PLATFORM`), NOT NULL DEFAULT `BYOK`; `provider_connection_id` is null on `PLATFORM` runs, which charge `DISCOVERY_CONTACT` credits per new contact. `leads.discovery_run_id` (composite FK, NO ACTION) and the hand-written `contacts_name_company_idx` on `(workspace_id, company_id, lower(first_name), lower(last_name)) WHERE deleted_at IS NULL` support "View leads" and the name + company dedupe.

**`companies`**

| Column | Type | Notes |
|--------|------|-------|
| `name` | text | IDX GIN trgm |
| `domain` | text | Registrable domain. UQ(`workspace_id`,`domain`) WHERE `deleted_at IS NULL` |
| `website_url`, `linkedin_url` | text | URLs only, no scraping |
| `industry`, `sub_industry` | text | Normalized taxonomy |
| `employee_count`, `employee_range` | int, text | |
| `revenue_range`, `funding_stage`, `last_funding_at` | text, text, date | |
| `hq_country`, `hq_region`, `hq_city` | char(2), text, text | |
| `description` | text | |
| `technologies`, `keywords` | text[] | IDX GIN |
| `status` | enum `ACTIVE`,`EXCLUDED`,`DO_NOT_CONTACT` | |
| `enriched_at`, `deleted_at` | timestamptz | `enriched_at`: last company enrichment (ENR-03) |
| `enrichment_requested_at`, `research_requested_at` | timestamptz NULL | Since P2.6 (ADR-0050): pending markers for company enrichment and homepage facts; partial indexes `WHERE … IS NOT NULL` |
| `research_outcome`, `researched_at` | enum `FOUND`,`NONE`,`UNREACHABLE`,`BLOCKED` NULL, timestamptz NULL | Since P2.6: the last homepage research. `NONE` within 90 days is not charged again |

**`contacts`**

| Column | Type | Notes |
|--------|------|-------|
| `company_id` | uuid FK NULL | |
| `first_name`, `last_name`, `full_name` | text | `full_name` IDX GIN trgm |
| `title`, `seniority`, `department` | text, enum, text | `seniority`: `C_LEVEL`,`VP`,`DIRECTOR`,`MANAGER`,`SENIOR`,`ENTRY`,`OWNER`,`PARTNER`,`UNKNOWN` |
| `email`, `email_normalized` | text | UQ(`workspace_id`,`email_normalized`) WHERE `email_normalized IS NOT NULL AND deleted_at IS NULL` |
| `email_status` | enum `UNVERIFIED`,`NOT_FOUND`,`VALID`,`CATCH_ALL`,`UNKNOWN`,`INVALID`,`DISPOSABLE`,`ROLE` | `NOT_FOUND` = email finder found nothing, so the contact can't be enrolled (PRD ENR-01) |
| `email_verified_at` | timestamptz | Freshness check before send (default 60 days) |
| `email_confidence` | smallint NULL | Since P2.6 (ADR-0050): the email finder's 0–100 score (CHECK 0–100); cleared when the address is edited |
| `verification_requested_at`, `email_search_requested_at` | timestamptz NULL | Since P2.6: pending markers for verification and email finding (the "Verifying…" state, the stale reconcilers); partial indexes `WHERE … IS NOT NULL` |
| `linkedin_url` | text | Profile URL only |
| `country`, `timezone` | char(2), text | Drives country policy and send window |
| `lawful_basis` | enum `LEGITIMATE_INTEREST`,`CONSENT`,`CUSTOMER_PROVIDED` | Required |
| `source` | enum `DISCOVERY`,`IMPORT`,`MANUAL`,`ENRICHMENT` | |
| `status` | enum `ACTIVE`,`DO_NOT_CONTACT` | `DO_NOT_CONTACT` is a workspace choice ("Exclude", with `do_not_contact_reason`), separate from suppression (ADR-0049) |
| `row_version` | int | Since P2.5 (ADR-0049): `If-Match` on PATCH |
| `last_contacted_at` | timestamptz | |
| `deleted_at` | timestamptz | |

**`data_provenance`**: `entity_type` enum(`COMPANY`,`CONTACT`), `entity_id`, `provider` (for example `apollo`, `hunter`, `csv_import`, `manual`), `provider_record_id`, `fields text[]` (which fields came from this source), `discovery_run_id` NULL, `import_id` NULL, `retrieved_at`, `cost_micros`. IDX(`workspace_id`,`entity_type`,`entity_id`). Used for GDPR Art. 14 source disclosure and provider ToS audits.

**`imports`**: `file_object_id` FK, `status` enum(`UPLOADED`,`MAPPING`,`QUEUED`,`PROCESSING`,`COMPLETED`,`FAILED`), `column_mapping jsonb`, `row_count`, `rows_imported`, `rows_updated`, `rows_skipped`, `rows_failed`, `lawful_basis_attestation jsonb` (`{basis, sourceDescription, attestedByUserId, attestedAt}`, **required**), `error_report_file_id`, `created_by_user_id`, `finished_at`.
  *As implemented (`import_batches`, P2.4, ADR-0048, migration `20261204100000_csv_import`):* no `file_objects`; the file key, SHA-256 and size are inline (`file_storage_key`, `file_sha256`, `file_size_bytes`) and the report is `error_report_key`. The attestation is four columns (`lawful_basis`, `source_description`, `attested_by_user_id`, `attested_at`), nullable while mapping and required from `QUEUED` on (CHECK `import_batches_attested_chk`). Added: `encoding`, `columns`, `icp_id`, `data_source_id`, `rows_processed` (resume cursor), `rows_duplicate`, `rows_suppressed`, `error_code`, `error_message`, `recoveries`, status `EXPIRED`; partial unique `import_batches_one_active_per_workspace` (QUEUED/PROCESSING) and `(status, updated_at)`. `leads.import_batch_id` (composite FK, NO ACTION) supports "View leads".

**`research_facts`**: `company_id` FK, `contact_id` NULL, `type` enum(`NEWS`,`HIRING`,`FUNDING`,`PRODUCT_LAUNCH`,`TECH_STACK`,`CONTENT`,`PARTNERSHIP`,`AWARD`,`OTHER`), `statement` (≤280 chars), `source_url` **NOT NULL**, `source_title`, `published_at`, `retrieved_at`, `expires_at`, `confidence numeric(3,2)`, `ai_run_id`. IDX(`workspace_id`,`company_id`,`expires_at`).
  *As implemented (P2.6, ADR-0050, migration `20261206100000_enrichment_verification`):* company-level facts only, so no `contact_id` (AIC-ACT-RES) and no `published_at`. Added `created_by_user_id` (set for facts added by hand, ENR-04 AC3). CHECKs: `statement` 1–280 characters, `source_url ~* '^https?://'`. Composite FK to companies with cascade.

**`email_verifications`**: `email_normalized`, `contact_id` NULL, `provider`, `result` enum(`VALID`,`INVALID`,`CATCH_ALL`,`UNKNOWN`,`DISPOSABLE`,`ROLE`), `sub_status`, `raw jsonb` (trimmed), `checked_at`, `expires_at`, `cost_micros`. IDX(`workspace_id`,`email_normalized`,`checked_at DESC`).
  *As implemented (P2.6, ADR-0050):* `expires_at` = `checked_at` + 60 days, or `checked_at` for `UNKNOWN` (never re-used). A check younger than `expires_at` for the same address in the same workspace is copied to a contact at no charge (ENR-02 AC5). `raw` keeps only the provider's result flags. `cost_micros` stays NULL (the platform's price is on `provider_calls`). Composite FK to contacts with cascade.

**`leads`**

| Column | Type | Notes |
|--------|------|-------|
| `contact_id`, `icp_id`, `persona_id` | uuid FK | UQ(`contact_id`,`icp_id`) |
| `stage` | enum `NEW`,`QUALIFIED`,`ENROLLED`,`CONTACTED`,`REPLIED`,`INTERESTED`,`MEETING_BOOKED`,`WON`,`LOST`,`DISQUALIFIED` | |
| `score` | smallint 0–100 | |
| `tier` | enum `A`,`B`,`C`,`D` | |
| `score_breakdown` | jsonb | `{fit, persona, dataQuality, intent, engagement, aiAdjustment, reasons[], schemaVersion}` |
| `scoring_version`, `scored_at` | text, timestamptz | |
| `score_override`, `overridden_by_user_id` | smallint NULL, uuid NULL | |
| `owner_user_id` | uuid NULL | |
| `disqualified_reason` | text | |

IDX(`workspace_id`,`icp_id`,`tier`,`score DESC`).

  *As implemented (P2.8, ADR-0052, migration `20261208100000_lead_scoring`):* `persona_id` is `segment_id` (→ `target_segments`, the best-matching persona). There is no `score_breakdown` or `scoring_version` column on `leads`: each change is a `lead_scores` row (below). `tier` is the **effective** tier (`tier_override` if set, else the computed tier), so tier filters and the index read one column. Added `tier_override lead_tier`, `override_reason` (CHECK ≤ 500), `overridden_at` (with `overridden_by_user_id`); `score_override` stays unused. `score_requested_at` (DEFAULT `now()`) is the pending marker for `score.lead`: set on insert and by a rescore, cleared when scored; partial index `leads_score_pending_idx (workspace_id, icp_id) WHERE score_requested_at IS NOT NULL`. `disqualified_reason` has a 500-character CHECK (NOT VALID). Disqualify sets `stage = DISQUALIFIED`; the previous stage is kept in the `DISQUALIFIED` activity's metadata (`{from}`) for requalify. Also `discovery_run_id` and `import_batch_id` (P2.3, P2.4).

**`lead_scores`** (P2.8): one row per change of a lead's score: `score`, `tier` (computed), `breakdown jsonb` (`{fit, persona, dataQuality, intent: null, engagement: null, aiAdjustment: null, weights, reasons[{component, code, outcome, text}], inputHash, schemaVersion: 1}`), `scoring_version` (`v1`), `icp_version`, `ai_adjustment` (NULL until SCO-06), `computed_at`. IDX(`workspace_id`,`lead_id`,`computed_at DESC`). A rescore with the same `inputHash` adds no row.

**`lead_activities`**: the lead timeline: `type` enum (`CREATED`, `SCORED` with `{leadScoreId}`, `STAGE_CHANGED`, `DISQUALIFIED` with `{from}`, `TIER_OVERRIDDEN` with `{from, to}`, …), `actor_type`, `actor_user_id`, `metadata jsonb`, `occurred_at`. Owned by `scoring`.

**`lead_lists`**: `name`, `description`, `created_by_user_id`.
**`lead_list_members`**: PK(`lead_list_id`,`lead_id`), `workspace_id`, `added_by_user_id`, `added_at`.

### 5.4 Outreach

**`sending_domains`**: `domain`, `spf_status`, `dkim_status`, `dmarc_status` (enum `PASS`,`FAIL`,`MISSING`,`UNKNOWN`), `dmarc_policy`, `mx_status`, `dkim_selectors text[]`, `check_details jsonb`, `last_checked_at`. UQ(`workspace_id`,`domain`). As implemented (ADR-0053), `check_details` is `{managedBy, preset, spf, dkim (+selector), dmarc, mx, schemaVersion: 1}`, each record `{status, found[], problems[{code,text}], advisories[]}`; `managedBy` is set for consumer domains (gmail.com, outlook.com, …), which pass.

**`mailboxes`** (implemented as `inbox_connections`, owned by the `mailboxes` module, ADR-0033/0053)

| Column | Type | Notes |
|--------|------|-------|
| `owner_user_id` | uuid FK | The person whose mailbox it is |
| `provider_connection_id` | uuid FK → `provider_connections` | Encrypted OAuth tokens or SMTP/IMAP credentials (`category = MAILBOX`; SMTP/IMAP settings in its `config`, password sealed as JSON, no hint) |
| `sending_domain_id` | uuid FK | |
| `provider` | enum `GOOGLE`,`MICROSOFT`,`SMTP_IMAP` | `MICROSOFT` (Graph) and `GOOGLE` (Gmail API) are OAuth mailboxes since P3.1b (ADR-0054) |
| `email_address`, `email_normalized`, `display_name` | text | Partial UQ(`workspace_id`,`email_normalized`) WHERE `deleted_at IS NULL`; disconnecting soft-deletes the row |
| `signature_text`, `signature_html` | text | |
| `status` | enum `CONNECTED`,`PAUSED`,`ERROR`,`DISCONNECTED` | |
| `status_reason` | text | `MANUAL`, `THROTTLED`, `BOUNCE_RATE`, `AUTH_FAILED`, `CONNECTION_FAILED`, `OWNER_REMOVED` (ADR-0053 §4) |
| `daily_limit`, `min_interval_seconds` | int | Defaults 30 and 120 |
| `ramp_up` | jsonb | `{startedAt, startLimit, dailyIncrement}` |
| `sync_cursor` | jsonb | Gmail `historyId`, Graph `deltaLink` or IMAP `{inbox: {uidValidity, uidNext}, sentFolder}` (set by the connect test). OAuth connects seed `{historyId}` (Gmail) or `{since}` (Microsoft), so sync (P3.6) never imports old mail (ADR-0054 §6) |
| `next_free_slot_at` | timestamptz | Next send slot after spacing (scheduler, [architecture/06](architecture/06-background-jobs.md) §7) |
| `smtp_saves_sent` | bool NULL | SMTP/IMAP only. If false, outreach is APPENDed to the IMAP Sent folder (ADR-0023) |
| `last_synced_at`, `last_sent_at` | timestamptz | |
| `sync_failures`, `sync_retry_at`, `sync_error_code` | int default 0, timestamptz NULL, text NULL | As built in P3.6 (ADR-0063): consecutive inbox read failures, when the next sync may run (3 min, doubling, capped at 60 min) and the last `MailboxErrorCode`. A successful sync resets all three. The Graph cursor is `{since}` until the first delta round, then `{nextLink}` or `{deltaLink}` |
| `health` | jsonb | `{checkedAt, lastErrorCode, sent7d, hardBounces7d, bounceRate7d, pausedUntil}`; `pausedUntil` ends a throttle pause |

**`campaigns`**

| Column | Type | Notes |
|--------|------|-------|
| `business_profile_id`, `icp_id`, `offering_id` | uuid FK | |
| `name` | text | |
| `status` | enum `DRAFT`,`PENDING_APPROVAL`,`SCHEDULED`,`ACTIVE`,`PAUSED`,`COMPLETED`,`ARCHIVED` | State machine in ARCHITECTURE.md §7.6 |
| `start_at` | timestamptz NULL | Optional scheduled start |
| `approved_by_user_id`, `approved_at` | uuid NULL, timestamptz NULL | Latest launch approval. Cleared when leads, sequence or mailboxes change |
| `autonomy_level` | enum `L0`,`L1`,`L2`,`L3` | Default `L1`. L2 is V1, L3 is Future |
| `allow_catch_all` | bool | Default false. When true, catch-all emails are capped at 10% of daily volume |
| `language` | text (BCP-47) | |
| `timezone_mode`, `timezone` | enum `RECIPIENT`,`FIXED`, text | |
| `send_window` | jsonb | `{days:[1..5], start:"09:00", end:"17:00"}`. As implemented (ADR-0057 §6), validated by `SendWindowSchema` and copied from the workspace's `defaultSendWindow` at creation |
| `daily_cap` | int | Campaign-level cap on top of mailbox caps |
| `stop_on_reply` | bool | Default true, cannot be disabled in MVP |
| `track_opens`, `track_clicks` | bool | Default false |
| `booking_url` | text | |
| `settings` | jsonb | |
| `paused_reason` | enum NULL `MANUAL`,`BOUNCE_THRESHOLD`,`OUT_OF_CREDITS`,`EMAIL_LIMIT_REACHED`,`NO_HEALTHY_MAILBOX`,`WORKSPACE_SUSPENDED`,`PAST_DUE` | Auto-pauses resume automatically when the cause clears (except `BOUNCE_THRESHOLD` and `MANUAL`) |
| `launched_at`, `created_by_user_id`, `deleted_at` | | |

**`campaign_approvals`**: `campaign_id` FK, `requested_by_user_id`, `status` enum(`PENDING`,`APPROVED`,`REJECTED`,`CANCELED`), `decided_by_user_id`, `decided_at`, `comment`, `launch_check_snapshot jsonb` (results at request time), `config_hash` (hash of leads, sequence and mailboxes. A mismatch cancels the request, per PRD APR-04 AC3). Partial UQ(`campaign_id`) WHERE `status = 'PENDING'`. IDX(`workspace_id`,`status`).

**`campaign_steps`**: `campaign_id` FK, `step_order`, `type` enum(`EMAIL`,`MANUAL_TASK`), `delay_days`, `business_days_only bool`, `thread_mode` enum(`NEW_THREAD`,`REPLY_IN_THREAD`), `intent` enum(`INTRO`,`FOLLOW_UP`,`VALUE_ADD`,`SOCIAL_PROOF`,`BREAKUP`), `subject_template`, `body_template`, `ai_instructions`. UQ(`campaign_id`,`step_order`). (A/B variants come later via `campaign_step_variants`.)

**`campaign_mailboxes`**: PK(`campaign_id`,`mailbox_id`), `workspace_id`, `weight`. As implemented (ADR-0057 §7), `weight` is 1 to 10 and leads are shared by weight × capacity left today at activation (P3.4); the set is replaced as a whole by `PATCH /campaigns/:id`.

As implemented in P3.2 (ADR-0057 §5), new campaigns get the default sequence: Intro (day 0, `NEW_THREAD`), Follow-up (+3), Value add (+4), Break-up (+5), `REPLY_IN_THREAD`, `business_days_only`. A sequence has 1 to 6 `EMAIL` steps; `MANUAL_TASK` arrives with CAM-09. Kept steps keep their ids when the sequence is replaced; `step_order` is renumbered in one transaction.

**`campaign_enrollments`**

| Column | Type | Notes |
|--------|------|-------|
| `campaign_id`, `lead_id`, `contact_id` | uuid FK | UQ(`campaign_id`,`contact_id`) |
| `mailbox_id` | uuid FK | Sticky sender for the whole sequence |
| `thread_id` | uuid FK NULL | Set after first send |
| `status` | enum `PENDING`,`ACTIVE`,`PAUSED`,`REPLIED`,`BOUNCED`,`UNSUBSCRIBED`,`COMPLETED`,`STOPPED` | |
| `current_step_order` | int | |
| `next_action_at` | timestamptz | **Partial IDX(`next_action_at`) WHERE `status = 'ACTIVE'`** (scheduler hot path) |
| `scheduled_send_at` | timestamptz NULL | Set when a send slot is reserved, cleared after send or skip. Partial IDX(`mailbox_id`, `scheduled_send_at`) WHERE NOT NULL (capacity counting) |
| `paused_until`, `stop_reason` | timestamptz, text | As built (P3.6, ADR-0063): `paused_until` is set only by the out-of-office rule (return date clamped to [tomorrow, +30 days], default +7 days); the scheduler tick resumes the lead once it passes. A reply sets `stop_reason = 'replied'` on leads it stops that were never emailed |
| `last_block_reason`, `last_block_at` | text NULL, timestamptz NULL | As implemented (P3.4, ADR-0060): the last SendPolicy block or send failure for the lead (`SP-05:SUPPRESSED`, `SEND_TRANSIENT:<code>`), so the hold is explainable (SND-02 AC2). No PII |
| `enrolled_at`, `last_sent_at`, `completed_at` | timestamptz | |

Partial UQ(`workspace_id`,`contact_id`) WHERE `status IN ('PENDING','ACTIVE','PAUSED')`. A contact can be in only one live sequence per workspace. A Draft's PENDING rows count, so a draft reserves its leads (owner decision 2026-12-07, ADR-0057); removing a never-contacted lead deletes its PENDING row, and archiving a Draft stops them (`stop_reason = 'campaign_archived'`).

**`message_drafts`**: `enrollment_id` FK, `step_id` FK, `version`, `subject`, `body_text`, `body_html` NULL, `status` enum(`PENDING_GENERATION`,`NEEDS_REVIEW`,`APPROVED`,`REJECTED`,`SUPERSEDED`,`SENT`), `lint_warnings jsonb`, `fact_ids uuid[]`, `ai_run_id`, `edited_by_user_id`, `approved_by_user_id`, `approved_at`. Partial UQ(`enrollment_id`,`step_id`) WHERE `status IN ('PENDING_GENERATION','NEEDS_REVIEW','APPROVED')`. IDX(`workspace_id`,`status`) for the review queue. Since P3.3 (ADR-0058 §6): status `GENERATION_FAILED` (not in the live key, so a retry can create the next version), `origin` enum(`AI`,`TEMPLATE`), `has_blocking_issues bool`, `instructions text NULL` (the regenerate instruction, ≤ 500), `credit_reservation_id uuid NULL`, `failure_code text NULL`, `edited_at timestamptz NULL`; `lint_warnings` holds every lint issue `[{code, severity BLOCK|WARN, message, excerpt?}]`. `campaigns` gains `generation_paused_reason campaign_pause_reason NULL` and `generation_paused_at` (draft generation paused for lack of credits, even on a Draft).

Since P3.7 (ADR-0064): `message_drafts.injection_suspected bool NOT NULL DEFAULT false`. The AIC-OUT prompt-injection flag is copied from the pipeline result, and *Approve all that pass* leaves those drafts out.

**`campaign_lead_runs`** (owner `campaigns`, P3.7, ADR-0064): one Quick start or lead refill run of a campaign. Columns:
- `campaign_id` and `discovery_run_id`: composite FKs, both `Cascade`;
- `kind` enum(`QUICK_START`,`REFILL`);
- `status` enum(`FINDING`,`PREPARING`,`ENROLLING`,`DRAFTING`,`DONE`,`FAILED`,`CANCELED`);
- `actor_user_id`: the user the run acts as; no FK, access is re-checked per stage;
- `tiers text[]`;
- `credit_budget int NULL`: refill only; a calendar month's sum is held under `campaigns.settings.leadRefill.monthlyCreditCap`;
- `preparing_since`, `found`, `enrolled`, `drafts_queued`, `failure_code`, `finished_at`.

Indexes: partial UQ(`campaign_id`) WHERE `status IN ('FINDING','PREPARING','ENROLLING','DRAFTING')` (one open run per campaign, hand-written SQL), and IDX(`workspace_id`,`discovery_run_id`). The table holds ids and counters only: it has no personal data and is listed so in `ERASURE_COVERAGE`. The refill setting lives in the existing `campaigns.settings` JSON (`leadRefill`), with no column of its own.

### 5.5 Messaging and inbox

**`email_threads`**: `mailbox_id` FK, `contact_id` NULL, `enrollment_id` NULL, `provider_thread_id`, `subject`, `last_message_at`, `last_inbound_at`, `status` enum(`OPEN`,`AWAITING_REPLY`,`CLOSED`), `assigned_user_id`, `is_unread`. IDX(`workspace_id`,`last_message_at DESC`).

**`email_messages`**

| Column | Type | Notes |
|--------|------|-------|
| `thread_id`, `mailbox_id` | uuid FK | |
| `enrollment_id`, `step_id`, `draft_id`, `contact_id` | uuid FK NULL | |
| `direction` | enum `OUTBOUND`,`INBOUND` | |
| `status` | enum `SENDING`,`SENT`,`FAILED`,`RECEIVED` | |
| `rfc_message_id` | text | Deterministic for outbound. UQ(`mailbox_id`,`rfc_message_id`) |
| `in_reply_to`, `references` | text, text[] | Threading |
| `provider_message_id` | text | |
| `from_email`, `to_emails`, `cc_emails` | text NULL, text[], text[] | `from_email` is nullable so an erasure can redact it (ADR-0059) |
| `subject`, `snippet` | text | |
| `body_text` | text | Quoted history stripped for inbound storage, with the original kept. As built (ADR-0063): the full text is stored; only `snippet` strips the quoted history |
| `body_html_sanitized` | text NULL | Sanitized server-side. Rendered in a sandboxed iframe |
| `is_bounce`, `bounce_type` | bool, enum `HARD`,`SOFT` NULL | |
| `inbound_kind` | enum `inbound_kind` NULL: `REPLY`,`AUTO_REPLY`,`OUT_OF_OFFICE`,`BOUNCE`,`UNSUBSCRIBE` | As built (P3.6, ADR-0063): the deterministic type of an inbound message ([architecture/07](architecture/07-email-infrastructure.md) §7). NULL for outbound rows and inbound rows stored before P3.6; SP-04 counts `REPLY`, `UNSUBSCRIBE` and NULL inbound rows |
| `attachments` | jsonb NULL | As built (P3.6, ADR-0063): inbound attachment metadata only, `[{name, contentType, size}]`. Attachment content and raw MIME are never stored. Cleared by erasure |
| `delivery_unconfirmed` | bool | True when crash reconciliation couldn't confirm delivery on an SMTP host without Sent copies, or on Microsoft and Gmail (owner decision 2026-12-09, ADR-0060). Treated as sent and never resent (ADR-0023) |
| `sent_at`, `received_at` | timestamptz | |
| `error_code`, `error_message` | text | |

Partial UQ(`enrollment_id`,`step_id`) WHERE `direction = 'OUTBOUND' AND status <> 'FAILED'`. This is the exactly-once guard. IDX(`workspace_id`,`thread_id`,`created_at`), IDX(`status`) WHERE `status = 'SENDING'` (reconciler). As implemented (P3.4, ADR-0060): the guard is `messages_exactly_once_key` on (`recipient_id`,`step_id`), plus partial IDX `messages_outbound_mailbox_day_idx` (`inbox_connection_id`,`created_at`) WHERE `direction = 'OUTBOUND'` to count a mailbox's sends today (migration `20261213100000_send_engine`). P3.5 (ADR-0062) adds partial IDX `messages_outbound_recipient_idx` (`recipient_id`,`created_at`) WHERE `direction = 'OUTBOUND'` for a campaign's recent attempts (the bounce auto-pause) and a contact's latest message (unsubscribe), migration `20261214100000_compliance_sending`. P3.6 (ADR-0063) adds the enum `inbound_kind`, `messages.inbound_kind` and `messages.attachments`, and `inbox_connections.sync_failures`, `sync_retry_at` and `sync_error_code` (migration `20261215100000_inbox_sync`, expand-only). No index on the sender address was added; contacts are matched through `contacts.email_normalized` in the mailbox's workspace. Inbound dedupe uses the existing (`workspace_id`, `inbox_connection_id`, `rfc_message_id`) key; a message without a Message-ID gets `<{sha256(raw), 40 hex}@lga.invalid>`.

**`email_events`** (append-only, analytics source): `message_id` NULL, `enrollment_id`, `campaign_id`, `step_id`, `mailbox_id`, `contact_id`, `type` enum(`SENT`,`FAILED`,`BOUNCED`,`REPLIED`,`POSITIVE_REPLY`,`UNSUBSCRIBED`,`OPENED`,`CLICKED`,`MEETING_BOOKED`), `dedupe_key` **UQ** (idempotent emission, [architecture/11](architecture/11-analytics.md) §2), `occurred_at`, `metadata jsonb`. IDX(`workspace_id`,`campaign_id`,`occurred_at`), BRIN(`occurred_at`).

**`reply_classifications`**: `message_id` FK UQ, `category` enum (see ARCHITECTURE.md §12.3), `confidence numeric(4,3)`, `sentiment` enum(`POSITIVE`,`NEUTRAL`,`NEGATIVE`), `summary`, `extracted jsonb` (`{oooReturnDate, referral:{name,email}, questions[]}`), `ai_run_id`, `overridden_category`, `overridden_by_user_id`, `overridden_at`.

**`tasks`** (owner `inbox`, as built in P4.1, ADR-0065): `type` enum(`RESPOND_TO_REPLY`,`REVIEW_CLASSIFICATION`), `status` enum(`OPEN`,`DONE`,`DISMISSED`), `conversation_id` and `message_id` (composite FKs, CASCADE), `assignee_user_id`, `notify_requested_at` (an email is pending), `notified_at`, `completed_at`, `completed_by_user_id`. Partial UQ `tasks_one_open_key` (`conversation_id`,`type`) WHERE OPEN; partial IDX `tasks_notify_pending_idx`; IDX(`workspace_id`,`status`,`assignee_user_id`). No title, so no personal data. Further types (`REVIEW_DRAFTS`, `MANUAL_STEP`, `FIX_MAILBOX`, `CONFIRM_SPEND`), a priority and a due date come with the features that need them.

Since P4.1 (ADR-0065): `reply_classifications.actions jsonb NOT NULL DEFAULT '[]'` (what was done because of the reply: type, time, lead ids and stages, and when it was taken back), the lead stage `NOT_INTERESTED`, and the partial index `messages_inbound_recent_idx` for the `reply-classification-missing` reconciler. An erasure clears `summary`, `extracted` and `actions`.

Since P4.2 (ADR-0066, owner `inbox`):
- **`conversation_replies`**: a reply written by a person. `conversation_id`, `answered_message_id` (composite FKs, CASCADE), `author_user_id`, `body_text`, `status` enum(`QUEUED`,`SENT`,`FAILED`,`BLOCKED`), `reason_code`, `idempotency_key` (UQ per workspace), `sent_at`. Partial IDX `conversation_replies_queued_idx` WHERE QUEUED.
- **`reply_suggestions`**: `message_id`, `version` (UQ per message), `status` enum(`PENDING`,`READY`,`FAILED`), `body_text`, `instructions`, `failure_code`, `requested_by_user_id`, `credit_reservation_id`, `ai_run_id`. Partial UQ `reply_suggestions_one_pending_key`.
- `messages.reply_id` with the partial UQ `messages_reply_once_key` WHERE OUTBOUND and not FAILED: a reply is sent once. It has no foreign key: `conversation_replies` already references `messages`, and a cycle would take both tables, `contacts` and `leads` out of the batched workspace purge (ADR-0038).
- `workspace_members.booking_url` (personal booking link; the workspace link is in `workspaces.settings`) and IDX `conversations`(`workspace_id`,`assigned_user_id`,`last_message_at` DESC).

### 5.6 Meetings

**`meetings`**: `contact_id` FK, `lead_id`, `campaign_id`, `thread_id` NULL, `status` enum(`PROPOSED`,`BOOKED`,`RESCHEDULED`,`CANCELED`,`COMPLETED`,`NO_SHOW`), `source` enum(`BOOKING_LINK`,`CALENDAR_INVITE`,`MANUAL`), `provider` enum(`CAL_COM`,`CALENDLY`,`GOOGLE`,`MICROSOFT`,`MANUAL`), `external_event_id`, `starts_at`, `ends_at`, `timezone`, `meeting_url`, `host_user_id`, `notes`. UQ(`workspace_id`,`provider`,`external_event_id`).

Since P4.3 (ADR-0067, owner `meetings`): `conversation_id` (instead of `thread_id`), `created_by_user_id`, `canceled_at`, `previous_lead_stage` (given back by a cancel) and `row_version` (If-Match).

### 5.7 Compliance

**`suppressions`**: `email_hash bytea` NULL, `email_normalized` NULL (set to NULL on erasure, hash kept), `domain` NULL, `reason` enum(`UNSUBSCRIBED`,`HARD_BOUNCE`,`COMPLAINT`,`MANUAL`,`ERASURE_REQUEST`,`OBJECTION`,`EXISTING_CUSTOMER`,`COMPETITOR`), `source_type`, `source_id`, `created_by_user_id`. Partial UQ(`workspace_id`,`email_hash`) WHERE `email_hash IS NOT NULL`, partial UQ(`workspace_id`,`domain`) WHERE `domain IS NOT NULL`. Checked at import, enrollment and send.

> **As implemented (P2.7, ADR-0051):** `reason` gains `INVALID_ADDRESS` (INVALID or DISPOSABLE verification results, `source_type = 'email_verification'`, `source_id` = contact). New `note text NULL` (≤ 500, shown to Owners and Admins, never audited). Indexes: `suppressions_list_idx (workspace_id, created_at DESC, id)` for the keyset list, and hand-written GIN trigram indexes `suppressions_email_trgm_idx` (`email_normalized`) and `suppressions_domain_trgm_idx` (`domain`) for search (migration `20261207100000_compliance`). Domains are stored normalized (lowercase, no `www.`); a domain entry also covers its subdomains. `source_type` values: `manual`, `csv`, `email_verification` (later `unsubscribe`, `complaint`, `dsar`). Checked at discovery, import, manual add and edit, find-email, verification and research before any credit is reserved; enrollment and send in Phase 3. `UNSUBSCRIBED`, `COMPLAINT`, `ERASURE_REQUEST` and `OBJECTION` entries cannot be removed.

**`dsar_requests`**: `requester_email_hash`, `requester_email_encrypted bytea`, `key_version`, `type` enum(`ACCESS`,`ERASURE`,`OBJECTION`,`RECTIFICATION`), `status` enum(`RECEIVED`,`VERIFYING`,`IN_PROGRESS`,`COMPLETED`,`REJECTED`), `received_at`, `due_at` (received + 30 days), `completed_at`, `handled_by_user_id`, `export_file_id`, `notes`.

> **As implemented (CMP-04, ADR-0059):** `type` is `ACCESS`, `ERASURE` or `OBJECTION` (no `RECTIFICATION`: correcting a record is the contact edit) and there is no `export_file_id` (the access export is streamed, never stored). Columns: `requester_email_hash bytea` (HMAC with the suppression pepper), `requester_email_encrypted bytea NULL` + `key_version int NULL` (null together, CHECK; `FieldCrypto`, AAD = workspace + id + `requester_email_encrypted`), `received_at` (now or up to 30 days back), `due_at` (CHECK `> received_at`), `identity_confirmed_at`, `identity_confirmed_by_user_id`, `completed_at`, `handled_by_user_id`, `rejected_at`, `rejection_reason` (≤ 500), `exported_at`, `result jsonb` (counts only), `notes` (≤ 2,000), `journaled_at`, `address_cleared_at`, `created_by_user_id`, `row_version`. Indexes: `(workspace_id, status, due_at)`, `(workspace_id, requester_email_hash)` and the partial unique `dsar_requests_one_open_key (workspace_id, requester_email_hash, type) WHERE status IN ('RECEIVED','VERIFYING','IN_PROGRESS')` (migration `20261212100000_dsar_erasure`). The encrypted address is cleared at once by an erasure and 30 days after close otherwise (`dsar-address-purge`).

**`unsubscribes`** (owner `compliance`; implemented P3.5, ADR-0062): one row per opt-out. `suppression_id` NULL, `contact_id` NULL (cleared by an erasure; the hash stays), `campaign_id` NULL, `message_id` NULL (the latest outbound message to the contact), `method` enum(`ONE_CLICK`,`LINK`,`REPLY`,`MANUAL`), `email_hash bytea`, `token_key_id` NULL (the unsubscribe-token key that signed the link), `occurred_at`. Composite FKs to suppressions, contacts, campaigns and messages (`NoAction`). Indexes `(workspace_id, occurred_at DESC)`, `(workspace_id, contact_id)`, `(workspace_id, message_id)`. Written by `UnsubscribeService` once per workspace, contact and campaign (a second POST changes nothing). Append-only for the app role except the columns an erasure clears.

### 5.8 Platform

**`kill_switches`** (owner `admin`, scope `platform`; implemented P3.5, ADR-0062): `scope` enum(`SENDING_GLOBAL`,`SENDING_WORKSPACE`,`SENDING_MAILBOX`,`AI_GLOBAL`,`AI_WORKSPACE`,`AI_TASK`,`PROVIDER`), `workspace_id` NULL (FK to workspaces, cascade; set for the workspace and mailbox scopes), `target` NULL (mailbox id, AI task key or provider key), `reason` (3 to 500 characters), `set_by_user_id`, `set_at`, `cleared_at` NULL, `cleared_by_user_id`. Active while `cleared_at IS NULL`; rows are never deleted. Indexes `(cleared_at, scope)` and the hand-written partial unique `kill_switches_active_key (scope, COALESCE(workspace_id, nil uuid), COALESCE(target, '')) WHERE cleared_at IS NULL` (migration `20261214100000_compliance_sending`). Read through `KillSwitches` (`platform/kill-switches`, 5 s cache; the send claim reads fresh).

**`integration_connections`**

| Column | Type | Notes |
|--------|------|-------|
| `provider` | text | `apollo`, `hunter`, `zerobounce`, `google_gmail`, `microsoft_graph`, `smtp_imap`, `google_calendar`, `cal_com`, ... |
| `category` | enum `DATA`,`VERIFICATION`,`SEARCH`,`MAILBOX`,`CALENDAR`,`CRM` | |
| `owner_user_id` | uuid NULL | Personal connections (mailbox, calendar) |
| `status` | enum `ACTIVE`,`ERROR`,`EXPIRED`,`REVOKED` | |
| `credentials_encrypted` | bytea | AES-256-GCM. AAD = `workspace_id`‖`id` |
| `key_version` | int | For key rotation |
| `scopes` | text[] | Granted OAuth scopes |
| `external_account_id`, `external_account_email` | text | |
| `token_expires_at` | timestamptz | Refresh scheduling |
| `config` | jsonb | Non-secret settings |
| `last_used_at`, `last_error_code`, `last_error_at`, `revoked_at` | | |

> **Implemented 2026-12-01 (P2.1, ADR-0044):**
> - `provider_connections` gains `secret_hint` (last 4 characters, the only part ever shown, kept after revoke), `last_error_message` (sanitised provider text, PRD DISC-01 AC2) and `last_tested_at`.
> - Partial unique index `provider_connections_active_data_key` on (`workspace_id`, `provider`) WHERE `revoked_at IS NULL AND category = 'DATA'`.
> - A CHECK makes a revoked row hold no ciphertext (crypto-shred).
>
> **Default data provider (2026-12-07, ADR-0056, migration `20261210100000_default_data_provider`, expand only):** `is_default boolean NOT NULL DEFAULT false`, set by `POST .../integrations/:connectionId/default`, with the partial unique index `provider_connections_one_default_data` on (`workspace_id`) WHERE `is_default AND revoked_at IS NULL AND category = 'DATA'`. Until a key is marked, the oldest live data key is the default (computed, never written).
>
> **OAuth mailboxes (P3.1b, ADR-0054, no migration):** `MailboxCredentials.createOAuth` writes a `category = MAILBOX` row with provider `microsoft_graph` or `google_gmail`:
> - `credentials_encrypted`: `{v: 1, accessToken, refreshToken}` sealed through `CredentialVault`; no `secret_hint`.
> - `scopes`: the granted scopes; `external_account_id`: the Graph user id, or for Gmail the normalised address; `external_account_email`: the mailbox address; `token_expires_at`: drives the `mailbox-token-refresh-due` reconciler.
> - `status = EXPIRED` with `last_error_code = PROVIDER_INVALID_GRANT` when a refresh is refused; such a row is not refreshed again until the user reconnects.
> - Reconnect replaces the tokens on the same row; member removal hands the row to the Owner (`MailboxCredentials.reassign`); disconnect crypto-shreds it.

**`provider_calls`** (implemented 2026-12-01, ADR-0044; owner `integrations`, scope `tenant-optional`): one row per provider call through `ProviderCaller`.
- Columns: `workspace_id` NULL for platform keys, `provider_connection_id` (composite FK, cascade), `provider`, `operation`, `status` enum(`SUCCESS`,`AUTH_FAILED`,`RATE_LIMITED`,`PROVIDER_ERROR`,`TIMEOUT`,`CIRCUIT_OPEN`,`INVALID_RESPONSE`,`REJECTED`), `http_status`, `attempts`, `latency_ms`, `units`, `cost_micros` (the provider's own cost when known), `actor_user_id`, `entity_type`, `entity_id`, `background_job_id`, `data_source_id`, `error_code`, `created_at`.
- No payloads, keys or personal data.
- IDX(`workspace_id`,`created_at` desc), IDX(`provider`,`created_at` desc). **Deleted after 90 days** (`provider-calls-purge` reconciler).

**`webhook_events`** (not tenant-scoped at intake): `provider`, `external_id`, `workspace_id` NULL (resolved during processing), `event_type`, `payload jsonb`, `signature_valid`, `status` enum(`RECEIVED`,`PROCESSED`,`FAILED`,`IGNORED`), `received_at`, `processed_at`, `error`. UQ(`provider`,`external_id`). As built (P5.2, ADR-0069): the payload holds only the ids the event mentions; invalid signatures are not stored.

**`file_objects`**: `kind` enum(`IMPORT_CSV`,`EXPORT_CSV`,`DSAR_EXPORT`,`ERROR_REPORT`), `storage_key`, `content_type`, `size_bytes`, `sha256`, `created_by_user_id`, `expires_at`.

**`notifications`** (owner `notifications`, as built in P4.3, ADR-0067): `user_id` FK (CASCADE), `type` (text, from `NOTIFICATION_CATALOG`), `refs jsonb` (ids and codes only), `dedupe_key`, `read_at`, `email_requested_at` (an email is pending). UQ(`workspace_id`,`user_id`,`dedupe_key`); IDX(`workspace_id`,`user_id`,`created_at` DESC); partial IDX `notifications_unread_idx` and `notifications_email_pending_idx`. No title, body or link: the text is built when read, so no personal data is kept. No foreign key to the subject. **Deleted after 90 days** (`notifications-purge`).

**`ai_runs`** (implemented 2026-11-27, ADR-0037: `workspace_id` NULL for platform self-tests, scope `tenant-optional`; `agent_run_id` without FK until `agent_runs` exists; request payload stored as block structure, sizes and hashes only): `agent_run_id` NULL, `task_key`, `prompt_version`, `provider`, `model`, `status` enum(`SUCCESS`,`BATCHED`,`INVALID_OUTPUT`,`CHECK_BLOCKED`,`MODEL_REFUSED`,`PROVIDER_ERROR`,`TIMEOUT`,`BUDGET_BLOCKED`), `check_results jsonb` (`[{id, outcome, detail}]` for AIC-* checks, [architecture/15](architecture/15-ai-security-controls.md)), `injection_suspected bool`, `attempt`, `input_tokens`, `cached_input_tokens`, `output_tokens`, `cost_micros bigint`, `latency_ms`, `batch_id` NULL, `entity_type`, `entity_id`, `request_payload jsonb` (redacted, **purged after 30 days**), `response_payload jsonb` (purged after 30 days), `error_code`. IDX(`workspace_id`,`created_at`), IDX(`task_key`,`created_at`).

**`agent_runs`**: `agent_type` enum(`WEBSITE_ANALYST`,`ICP_STRATEGIST`,`SEARCH_PLANNER`,`RESEARCHER`,`LEAD_SCORER`,`COPYWRITER`,`REPLY_CLASSIFIER`,`REPLY_ASSISTANT`), `status`, `entity_type`, `entity_id`, `steps jsonb` (`[{key,status,startedAt,finishedAt,errorCode}]`), `total_cost_micros`, `created_by_user_id`, `started_at`, `finished_at`.

**`subscriptions`**: `workspace_id` UQ, `provider` enum(`STRIPE`,`PADDLE`,`LEMON_SQUEEZY`), `external_customer_id`, `external_subscription_id`, `plan_key`, `billing_interval` enum(`MONTHLY`,`ANNUAL`), `status` enum(`ACTIVE`,`PAST_DUE`,`CANCELED`,`INCOMPLETE`), `extra_seats`, `extra_mailboxes`, `current_period_start`, `current_period_end`, `cancel_at`, `grace_period_ends_at` (failed payment + 7 days). Trials have no row here. They live on `workspaces.trial_ends_at`.

> **As implemented (P5.2, ADR-0069, owner `billing`):**
> - `subscriptions` also has `credit_anchor` and `credit_invoice_ref` (the paid period that monthly credits are counted from), `pending_*` and `external_schedule_id` (a planned downgrade), `price_map_version`, `stopped_for_deletion` and `last_synced_at`. `status` gained `UNPAID`.
> - `billing_checkouts`: one hosted checkout (`kind` `SUBSCRIPTION` or `PACK`, what was chosen, `status` `OPEN`, `PROCESSING`, `COMPLETED`, `EXPIRED` or `FAILED`, Stripe ids, `refunded_at`). UQ(`provider`,`external_session_id`).
> - `payment_events`: one row per payment, failed attempt, refund or dispute. Ids and amounts only.
> - `billing_archives`: financial records of purged workspaces. No foreign key, no personal data. **Deleted after 7 years** (`billing-archives-purge`).
> - `workspaces.read_only_since` and `read_only_reason` (`TRIAL_ENDED`, `CANCELED`).

**`credit_grants`** (credit ledger, "buckets")

> **As implemented (P2.2, ADR-0046):** written only by `CreditsService` (billing). `usage_ledger` gained `release_reason text` (why a reservation was not charged). ADR-0055 adds the actions `DISCOVERY_CONTACT`, `EMAIL_FINDER` and `COMPANY_ENRICHMENT` (plain text, no migration) and the partial index `usage_ledger_credit_history_idx (workspace_id, id DESC) WHERE metric = 'CREDITS'` for the credit history.

| Column | Type | Notes |
|--------|------|-------|
| `source` | enum `TRIAL`,`PLAN`,`PACK`,`ADJUSTMENT`,`REFUND` | |
| `granted_millicredits` | bigint | 1 credit = 1,000 millicredits (supports 0.2-credit actions) |
| `remaining_millicredits` | bigint | Decremented on settle. CHECK ≥ 0 |
| `period_start`, `expires_at` | timestamptz | PLAN expires at period end. PACK expires after 12 months. TRIAL at trial end |
| `external_ref` | text | Payment or invoice id (idempotency) |
| `granted_by_user_id`, `reason` | uuid NULL, text | Required for `ADJUSTMENT` (Super Admin, audited) |

UQ(`source`,`external_ref`) WHERE `external_ref IS NOT NULL`. Partial UQ(`workspace_id`) WHERE `source = 'TRIAL'` (one trial grant per workspace). IDX(`workspace_id`,`expires_at`) WHERE `remaining_millicredits > 0`. **Spend order:** PLAN/TRIAL grants first, then PACK and ADJUSTMENT grants ordered by `expires_at` (PRD BIL-03 AC2). The balance is `SUM(remaining_millicredits)` over unexpired grants, cached in Valkey and recomputed under a row lock (`SELECT … FOR UPDATE`) at reservation.

**`usage_records`** (debits and metered usage): `metric` enum(`CREDITS`,`EMAIL_SENT`,`DISCOVERY_RESULT`,`AI_COST_INTERNAL`), `action` text (for `CREDITS`: `VERIFICATION`, `AI_DRAFT`, `AI_REPLY`, `RESEARCH`, `WEBSITE_ANALYSIS`, `ICP_GENERATION`, `SCORE_ADJUST`), `quantity bigint` (millicredits for `CREDITS`, count otherwise), `status` enum(`RESERVED`,`SETTLED`,`RELEASED`), `grant_debits jsonb` (`[{grantId, millicredits}]`, set on settle), `shortfall_millicredits bigint DEFAULT 0` (absorbed if a grant expired between reserve and settle), `unit_cost_micros` (internal cost), `period char(7)` (`YYYY-MM`, billing period), `reference_type`, `reference_id`, `actor_user_id`, `idempotency_key` UQ. IDX(`workspace_id`,`metric`,`period`). Monthly email allowance = `SUM(quantity)` of `EMAIL_SENT` in the current period. Reservations older than 1 h are released by the reconciler.

Plan definitions (prices, seats, mailboxes, emails/month, monthly credits, contacts stored, active campaigns, business profiles) are **code/config** (`platform/billing/plans.ts`, mirroring PRD §8), not DB rows. Per-workspace overrides set by Super Admins live in `workspaces.settings.limitOverrides`.

### 5.9 Analytics rollups

As built in P5.1 (ADR-0068, owner `analytics`):

**`campaign_daily_stats`**: PK(`workspace_id`,`campaign_id`,`date`), `sent`, `failed`, `hard_bounced`, `soft_bounced`, `rejected`, `replied`, `positive`, `unsubscribed`, `meetings`. IDX(`workspace_id`,`date`). No per-step rows (step figures come from events) and no cost columns until ANA-06.
**`mailbox_daily_stats`**: PK(`workspace_id`,`inbox_connection_id`,`date`) with the same counts.
**`analytics_rollup_state`**: PK(`workspace_id`), `timezone`, `rolled_through` (events stored up to here are included), `complete_before` (days before it are complete), `dirty_from` (the earliest removed event). All CASCADE from `workspaces`.

Late events are found through IDX `message_events(workspace_id, created_at)`; ranges use IDX `message_events(workspace_id, occurred_at)`. Rollups are recomputed idempotently from `message_events` (hourly for today, nightly for the trailing 3 days).

---

## 6. Indexing Strategy

| Access path | Index |
|-------------|-------|
| Tenant list views | `(workspace_id, created_at DESC)` or `(workspace_id, <filter>, <sort>)` |
| Scheduler hot path | `campaign_enrollments (next_action_at) WHERE status = 'ACTIVE'` |
| Reconcilers | Partial indexes on transient statuses (`analysis_runs`, `discovery_runs`, `email_messages WHERE status='SENDING'`) |
| Dedupe | `companies (workspace_id, domain)`, `contacts (workspace_id, email_normalized)`, both partial on `deleted_at IS NULL` |
| Suppression check | `suppressions (workspace_id, email_hash)` and `(workspace_id, domain)` |
| Fuzzy search | GIN `gin_trgm_ops` on `companies.name`, `contacts.full_name`; since P2.5 also `companies.domain`, `contacts.email_normalized`, `contacts.title` (ADR-0049) |
| Pending work (P2.6, ADR-0050) | Partial btree on `contacts.verification_requested_at`, `contacts.email_search_requested_at`, `companies.enrichment_requested_at`, `companies.research_requested_at` (each `WHERE … IS NOT NULL`) |
| Records grids (P2.5, ADR-0049) | Partial btree `WHERE deleted_at IS NULL`: contacts `(workspace_id, email_status)`, `(workspace_id, source)`, `(workspace_id, country)`, `(workspace_id, full_name, id)`; companies `(workspace_id, industry)`, `(workspace_id, hq_country)`, `(workspace_id, employee_range)`, `(workspace_id, name, id)`. "Recently deleted" and the purge use `(workspace_id, deleted_at) WHERE deleted_at IS NOT NULL` on both |
| Array filters | GIN on `companies.technologies`, `companies.keywords` |
| Time-series | BRIN on `email_events.occurred_at` |
| Threading | `email_messages (mailbox_id, rfc_message_id)` unique |

Prisma cannot express partial or GIN-trigram indexes, so these are added as hand-written SQL in migration files and documented in the schema with comments. Before Phase 6, every list endpoint is reviewed with `EXPLAIN (ANALYZE, BUFFERS)` on realistic seed volumes.

---

## 7. Multi-tenancy Enforcement

1. **Request layer:** `TenantGuard` verifies membership for `:workspaceId` and sets `WorkspaceContext` in AsyncLocalStorage.
2. **Data layer:** a Prisma client extension on tenant models:
   - adds `workspace_id = ctx.workspaceId` to `findMany`, `findFirst`, `count`, `updateMany`, `deleteMany` and `aggregate`;
   - rejects `findUnique`, `update` and `delete` by `id` alone. Repositories use compound `{ id, workspaceId }`;
   - injects `workspaceId` on `create` and throws if it differs from the context;
   - can be bypassed only with an explicit `withSystemContext()`, which is used by schedulers and webhooks, logged, and lint-flagged for review.
3. **Worker layer:** job payloads include `workspaceId`, and processors run inside `runWithWorkspaceContext(workspaceId)`.
4. **Tests:** a cross-tenant suite seeds two workspaces and asserts that every repository and endpoint isolates them.
5. **Database roles:**
   - `lga_migrator` has DDL and is used only by the `migrate` container.
   - `lga_app` has DML only and no DDL. On `audit_logs` it has INSERT/SELECT only.
   - `lga_readonly` has SELECT and is used for support and analytics tooling.
6. **RLS (V1 / Phase 7 hardening):** enable on `contacts`, `companies`, `email_messages`, `email_threads`, `integration_connections` and `suppressions`, with `USING (workspace_id = current_setting('app.workspace_id')::uuid)`. The setting is applied via `SET LOCAL` inside the transaction wrapper. Measure the overhead first.

---

## 8. Data Lifecycle

### 8.1 Retention defaults (workspace-overridable within limits)

| Data | Default retention | Mechanism |
|------|------------------|-----------|
| `crawled_pages.content_text` | 90 days after run | `maintenance.purge` nulls content and keeps metadata |
| `ai_runs` request/response payloads | 30 days | Payload columns nulled. Metrics kept 24 months |
| Soft-deleted companies and contacts (ADR-0049) | 30 days restorable, then hard-deleted with their leads, list memberships and provenance | `records-deleted-purge` reconciler. Contacts with outreach history are kept for the erasure procedure (§8.3) |
| Contacts never contacted | 12 months after `created_at` | Flagged, then deleted after a 30-day notice in-app |
| Uploaded import CSVs (ADR-0048) | Until the import ends (unstarted uploads: 24 h) | Deleted by the import runner; `import-files-purge` expires drafts |
| Import error reports (ADR-0048) | 30 days after the import ends | Row numbers and reasons only (no contact data); `import-files-purge` |
| Contacts contacted, no positive engagement | 24 months after `last_contacted_at` | Deleted, suppression hash kept if suppressed |
| Email message bodies | 24 months (configurable 6–36 months in V1, PRD CMP-05) | Body columns nulled, metadata kept for analytics |
| `research_facts` | `expires_at` (default 90 days) | Deleted |
| `email_verifications` | 12 months | Deleted (latest status lives on `contacts`) |
| `sessions`, `user_tokens` | 7 days after expiry | Deleted |
| `webhook_events` | 30 days | Deleted |
| `audit_logs` | 24 months | Deleted (or archived to object storage) |
| `suppressions` | Indefinite | Required to honor opt-outs |
| Deleted workspaces | 30-day restorable grace (`PENDING_DELETION`), then full deletion | `workspace.purge` job |
| Expired trials without a plan | Data kept 30 days (reply sync for 14 days), then deletion with warnings at day 14 and 25. **As built (owner decision 2026-12-30): read-only with reminders at day 14 and 25; nothing is deleted automatically yet** | `billing.trial-expiry` |
| Cancelled subscriptions | Read-only (export allowed) for 30 days after period end, then deletion warnings and purge after a further 30 days. **As built (owner decision 2026-12-30): read-only with a reminder at day 30; nothing is deleted automatically yet** | `billing.trial-expiry` |
| `credit_grants`, `usage_records`, `subscriptions` | 7 years (financial records), with personal data minimized | Retained. As built (P5.2, ADR-0069): the purge first copies them to `billing_archives` (except single credit uses) |
| Backups | Up to 6 months (monthly) | Erased data disappears as backups age out. This is documented in the privacy policy |

### 8.2 Re-verification freshness

Emails verified more than 60 days ago (configurable) are re-verified before the first send of a new enrollment.

### 8.3 Erasure (DSAR) procedure

> **As implemented (CMP-04, ADR-0059).** The steps below are the original design; the implementation follows them with these specifics.

For email `X` in workspace `O`, in one tenant transaction under an advisory lock on (`O`, hash of `X`):

1. Resolve `contacts` where `email_normalized = X`, soft-deleted ones included. Provenance rows hold no address, so nothing else is linked. (When only the hash is known, after a restore, every contact and verification address of the workspace is hashed and compared.)
2. Run the erasure participants in order (`ERASURE_PARTICIPANTS`, one per owning module):
   - **outreach history** (10): `messages` keep direction, status, step and timestamps; links (`contact_id`, `recipient_id`, `draft_id`), `from_email`, `to_emails`, `cc_emails`, `subject`, `snippet`, both bodies, `attachments` (since P3.6, ADR-0063) and `error_message` are cleared. `conversations.contact_id` and `subject`, `message_events.contact_id`, `recipient_id` and `metadata`, `meetings.contact_id`, `lead_id`, `notes` and `meeting_url`, `reply_classifications.summary` and `extracted`, and (P4.2, ADR-0066) the texts of `conversation_replies` and `reply_suggestions` are cleared. Aggregates stay correct.
   - **compliance** (15): `unsubscribes.contact_id` cleared (the hash stays); the suppression upserted.
   - **campaigns** (20): the `ai_runs` request and response of the person's drafts cleared; a Pending approval or Scheduled campaign returns to Draft; `campaign_recipients` deleted (drafts cascade).
   - **verification** (30): `email_verifications` of the contacts and unlinked rows for `X` deleted.
   - **prospecting** (40): the `contacts` rows hard-deleted; `leads`, `lead_scores`, `lead_activities`, `lead_list_members` and `field_provenance` cascade. `companies` and `data_sources` stay (no personal data).
3. Foreign keys to contacts stay `NoAction`: a table that a participant forgets makes the transaction fail. `ERASURE_COVERAGE` classifies every model, checked by the typecheck and a unit test.
4. `SuppressionWriter.protect` inserts or upgrades the `suppressions` row to `ERASURE_REQUEST` (never downgrades) with `email_normalized` and `note` cleared, so only the hash remains.
5. The request is completed with counts in `result`, its encrypted address is cleared, and `audit_logs` gets `dsar.completed` with the request id and counts, never the email.
6. After commit, a hash-only line is appended to the erasure journal (`system/erasure-journal/YYYY-MM.jsonl` in file storage) for restores; `erasure-journal-pending` retries a failed write.
7. Provider deletion requests, where needed, are recorded by hand in the request notes.

`message_events` and `unsubscribes` stay append-only for the app role except for the columns cleared above (column-level UPDATE grants, migration `20261212100100_dsar_erasure_grants`).

---

## 9. Migrations

- **Prisma Migrate.** Use `prisma migrate dev` locally and `prisma migrate deploy` from the one-off `migrate` container in staging and production.
- **Expand → migrate → contract.** Add nullable columns or new tables, deploy code that writes both, backfill with a job, then remove old columns in a later release. Never rename in place.
- Never edit an applied migration. A fix is always a new migration.
- Large-table index builds use `CREATE INDEX CONCURRENTLY` in a dedicated migration. Confirm Prisma's transaction handling for that migration.
- CI runs `prisma migrate diff` to ensure the schema and migrations agree, and applies all migrations to an empty database.
- Seeds (`prisma/seed.ts`) provide a demo workspace, users for each role and sample ICP/leads. They are for local and staging only.

---

## 10. Capacity and Scaling

**Year-1 estimate at launch scale** (ARCHITECTURE.md §18):

| Table | Rows (yr 1) | Approx. size incl. indexes |
|-------|-------------|----------------------------|
| contacts | 1M | 2–3 GB |
| companies | 200k | 0.5 GB |
| email_messages | 4M | 12–15 GB (bodies dominate) |
| email_events | 6M | 1.5 GB |
| ai_runs (payloads purged) | 5M | 2 GB |
| everything else | n/a | under 2 GB |
| **Total** | | **≈ 20–25 GB**, which fits on 100 GB NVMe with offsite backups |

**Scaling levers, in order:**

1. Purge jobs and body retention.
2. Monthly declarative partitioning of `email_events` and `ai_runs` past roughly 20M rows (raw SQL migration).
3. Move bodies of old messages to object storage.
4. Dedicated DB host, PgBouncer (transaction mode), read replica for analytics.
5. Columnar store for events only if rollups become insufficient.

---

## 11. Backups and Recovery

See ARCHITECTURE.md §17.6. In short: nightly encrypted `pg_dump` offsite in Phase 0, WAL archiving with point-in-time recovery in V1 or past 100 paying workspaces (RPO 15 min / RTO 4 h), and monthly restore drills into a temporary container (no permanent staging server at launch), each with a recorded checklist.

---

## 12. Open Questions

1. **Global vs per-tenant company data.** Company and contact records are per-tenant (proposed). A shared cross-tenant cache would cut provider costs but may violate provider licensing and blurs controller boundaries. Keep it per-tenant unless provider contracts explicitly allow sharing.
2. **Platform-wide suppression.** Should a hard bounce in one tenant mark the address invalid for all tenants? This is deliverability data rather than personal preference, so it is defensible, but it needs legal sign-off. Proposed: share hashed hard-bounce data only.
3. ~~Email body retention default~~ **Resolved:** 24 months (configurable in V1).
4. ~~Agency white-labeling tenancy level~~ **Resolved (AD-16):** a single tenancy level. Agency clients are `business_profiles`. A future Viewer/Client role can be scoped to business profiles via an optional `memberships.business_profile_ids uuid[]` column without changing tenancy.
