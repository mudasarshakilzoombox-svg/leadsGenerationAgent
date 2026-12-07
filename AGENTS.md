# AGENTS.md

Instructions for AI coding agents (Claude Code, Codex, Cursor, Copilot, etc.) and human contributors working in this repository.

## Project status

**Phase 0 (Foundations) built; Gate 1 sign-off pending. Phase 1 built; Phase 2 built (Gate 2 sign-off pending); Phase 3 started (P3.1, P3.2 built).** The monorepo foundation is in place: apps, packages, config, logging, errors, health, Docker, nginx, CI. Database schema v1 with tenant isolation, migrations and dev seed is in place (ADR-0033). Authentication (signup, verification, login, sessions, reset), workspace creation, invitations, team management and RBAC are implemented in the API (ADR-0034). The web dashboard (auth pages, admin shell, real read-only data, ADR-0035) uses a project-scoped, Explee-style shell: project switcher, campaigns in the sidebar, Performance dashboard, Sent and Email sequences pages (ADR-0036). Security utilities are in place in `packages/core/src/security/`: `SafeFetch` (SSRF), `FieldCrypto` (AES-256-GCM key rings) and `SignedTokens`/`UnsubscribeTokens` (HMAC). The AI layer is in place in `packages/core/src/platform/ai/` (ADR-0037): `AiGateway` (Anthropic + OpenAI + fake adapters, routing and pricing config, structured output with one repair, fallback, circuit breaker), `AiActionPipeline` (AIC checks, credit hook, action gates) and `ai_runs` metering. Google and Microsoft sign-in (AUTH-03, with a fake identity provider in fake mode) and profile settings (AUTH-06: name, time zone, password, email change with revert) are implemented. Workspace settings with ETag/If-Match (WS-06), delete with a 30-day restore and the batched `workspace.purge` (WS-07), the reconciler framework on the `maintenance` queue and Bull Board at `/admin/queues` (Super Admin + `ADMIN_IP_ALLOWLIST`) are implemented (ADR-0038). Quality gates are in place (ADR-0039): dependency-cruiser boundaries plus a table-ownership check, Renovate, gitleaks (pre-commit and CI), OpenAPI generated from the contracts (`/api/docs`, `docs/api/openapi.json`), and Playwright end-to-end plus axe checks on three viewports in CI. Production operations are in place (ADR-0040): server bootstrap, a server-only staging stack, a tag-triggered release workflow through staging to production with automatic rollback, Sentry with PII scrubbing, Grafana Alloy log shipping, and nightly age-encrypted backups to Backblaze B2 with a timed restore drill. Owner setup steps are in `docs/OPS_SETUP.md`; Gate 1 status is in `docs/reviews/GATE-1.md`. The Website Analyst (P1.1, BIZ-01 to BIZ-03, ADR-0041) is in place: business profiles from a URL, a robots-aware SafeFetch crawl of up to 25 pages on the `website` queue, the `website.extract` task with grounding checks, progress polling, review edits kept on re-analysis, a credits stub (fake mode only) and a 20-site golden set (`packages/core/fixtures/sites/`). The profile and offerings editor (P1.2, BIZ-04 to BIZ-06) is in place: a Businesses list with plan usage, archive/restore (frees a slot), name and brand voice editing, offerings add/edit/archive/reorder, and an unsaved-changes guard. The ICP Strategist (P1.3, ICP-01 to ICP-03, ADR-0042) is in place: ICP proposals after "Looks right" or with hints (`icp.generate`, first 3 free), a structured editor with all-country targeting, versioning (editing an active ICP creates the next version), activation with history and compare. Guided onboarding (P1.4, WS-08, ADR-0043) is in place: a resumable `/onboarding` flow from website to active ICP, checklist deep links, a one-time "first ICP activated" milestone (`user_milestones`), Owner-only checklist dismissal (`onboarding.dismiss`), and `docs/LONG_LEAD_TASKS.md` with owner, lead time and status. The Phase 1 exit review (`docs/reviews/PHASE-1-EXIT.md`) found every criterion met: 10 live sites, 98.6% of fields accurate or minor edit. It waits on the owner's spot-check. Invented page citations (AIC-OUT-03) in `website.extract` now get one repair attempt before the BLOCK (ADR-0045, `PromptModule.outputRepair`). The provider framework (P2.1, ADR-0044) is in place in `packages/core/src/modules/integrations/`: `ProviderCaller` (shared Valkey circuit breaker, per-key rate limit, retries with backoff and Retry-After, `provider_calls` metering, provenance via `PROVENANCE_SINK` into `data_sources`), `ProviderHttpClient` (the provider HTTP client: https to allow-listed hosts only), `CredentialVault` (keys tested before storing, last 4 shown, rotate with recent auth, revoke crypto-shreds), fixture-backed fakes (`packages/core/fixtures/providers/`), and the Channels page add/test/replace/revoke flow for BYOK keys (Hunter only, fake-backed until its P2.3 adapter). The credit ledger (P2.2, ADR-0046) is in place in `modules/billing`: `CreditsService` reserve → settle/release under a per-workspace advisory lock, deterministic idempotency keys (replays never charge twice), spend order (included credits, then packs; soonest expiry first), shortfall recording, 150 trial credits granted in the workspace-creation transaction, the `credit-reservations-stale` and `credit-trial-grant-missing` reconcilers, `GET /billing/credits` (+ `/history`), the Billing credits section and the in-app low/empty `CreditsBanner` (emails are Phase 5). Discovery (P2.3, DISC-02/03, ADR-0047) is in place: a deterministic search planner (ICP → plan in our vocabulary, editable), the Hunter adapter (free Discover for companies, Domain Search for named people, searches left; real mode after the owner runs `pnpm provider:check hunter`), estimate and confirmation above 500 contacts, `discovery_runs` on the `discovery` queue with live counters, cancel with partial results, suppressed and excluded companies skipped before any paid call, dedupe by email then name + company, leads with persona segments, 100% field provenance, the `discovery-run-stuck` reconciler, a read-only `compliance` module (`SuppressionChecker`), and the Find Leads → Run discovery → run progress → View leads screens. CSV import (P2.4, DISC-04, ADR-0048) is in place: a `FileStorage` port (`platform/files`, a private server volume via `FILE_STORAGE_DIR`), a streamed multipart upload (busboy; 4 KB sniff, UTF-8 or windows-1252; one `csv-parse` pass with the TM-08 limits), column mapping with auto-detection and a 20-row preview, the required lawful-basis attestation, the `import.process` job on the `discovery` queue (batched admission shared with discovery: dedupe by email then name + company, blank fields filled, suppressed and webmail rows skipped, provenance for every value, optional ICP leads, resumable), the error report download (row and reason, formula-escaped), the `import-stuck` and `import-files-purge` reconcilers, and the Import CSV → mapping → progress → summary screens. Records (P2.5, DISC-05/06, CMP-03, ADR-0049) are in place: allowlisted grid filters and sorts with a sort-bound keyset cursor and escaped trigram search, column visibility, multi-select with bulk exclude/include/delete/restore (≤ 500 ids, `{updated, skipped}`), manual add (lawful basis required) and If-Match edits recorded as MANUAL provenance, `contacts.edit` (Owner/Admin/Member) and `contacts.delete` (Owner/Admin), soft delete with a 30-day restore and the `records-deleted-purge` reconciler, lead lists (create, rename, delete, add contacts for an ICP, remove), a streamed and audited contacts CSV export (Owner/Admin, re-auth, 10/hour, no stored file), a data sources panel per field, and mobile card selection. Enrichment and verification (P2.6, ENR-01 to ENR-04 basic, ADR-0050) are in place: new `verification` and `enrichment` modules on their own queues; MillionVerifier with a platform key (`VERIFIER_API_KEY`, fake fixtures, real after `pnpm provider:check millionverifier`), 1 credit per definite result, never charged twice for the same email within 60 days (`email_verifications` freshness lookup, one `verify.batch` per workspace at a time), UNKNOWN and failures released; auto-verify after discovery, import and email changes (workspace setting `autoVerify`, default on) plus the `verification-auto` reconciler; Hunter email finder (with confidence) and company enrichment that fills only empty fields, both on the customer's key at 0 credits; homepage facts (2 credits, settled only when facts are found, cached 90 days) from a SafeFetch read of the homepage and the `research.extract` AI task, at most 3 facts each with its source URL, plus facts added or removed by hand; pending markers in Postgres with stale-request reconcilers; provenance for every enriched value; the email status badges with hints, bulk and detail actions, the homepage facts card and the auto-verify setting. Compliance part 1 (P2.7, CMP-01/02, ADR-0051) is in place: the suppression list (`SuppressionWriter` shared by api and worker, HMAC-hashed addresses plus normalized display, domains covering subdomains, search including hash-only rows, manual add, a 1 MB / 10,000-row CSV upload, removal except for `UNSUBSCRIBED`/`COMPLAINT`/`ERASURE_REQUEST`/`OBJECTION`, audit rows without addresses), INVALID and DISPOSABLE verification results added as `INVALID_ADDRESS`, suppression re-checked before verification and research reserve credits, the recipient country policy (catalog `platform/compliance/country-policies.ts` with DE/AT blocked without consent, the pure `evaluateCountryPolicy` hook for enrollment and SP-07, versioned attestation texts, the CA/AU and warning-countries attestations and per-country overrides stored in workspace settings through `WorkspaceSettingsService.setComplianceEntry`, all audited), country-policy and suppressed badges on contacts, and the Settings → Compliance page. Lead scoring (P2.8, SCO-01 to SCO-05, ADR-0052) is in place: a new `scoring` module with a deterministic, explainable scorer (fit, persona, data quality; per-ICP weights, default 50/30/20; tiers A ≥ 80, B ≥ 60, C ≥ 40), reasons and history in `lead_scores` (a new row only when the input hash changes), `score.lead` on the `scoring` queue draining `score_requested_at` markers (set on insert, by input changes and by a rescore) with the `scoring-pending` reconciler, tier overrides stored as the effective `leads.tier` (clear restores the computed tier), disqualify/requalify with the previous stage in the activity, rescore of an ICP lineage onto its active version with progress (`GET /icps/:id/scoring`), all under `contacts.edit` and audited, automatic homepage research for leads entering A/B (workspace setting `autoResearch`, default on), the Find Leads score sort, selection and bulk Add to list, the contact's lead score card and the ICP weights editor. The Gate 2 review (`docs/reviews/GATE-2.md`) is written: the ledger, provenance and suppression criteria pass (a 600-flow credit load test and a fake-provider pipeline rehearsal with 257 verified, scored leads), and its fixes F1 to F4 are in (no verification, enrichment, list add, restore or new lead for suppressed or excluded people). Sign-off waits on the owner's design-partner run with real providers (`infra/scripts/gate2-metrics.sql`). DSAR (CMP-04) and the erasure design are scheduled in Phase 3 before P3.4. SMTP/IMAP mailboxes (P3.1a, MBX-02/04/05/06, ADR-0053) are in place: a new `mailboxes` module (`inbox_connections`, `sending_domains`) with presets (Gmail, Outlook.com, Zoho, Hostinger, Fastmail, generic), a connect that tests SMTP and IMAP before storing (TLS or STARTTLS only, the mail host policy pins public IPs, 15 s deadline, errors mapped to the field to fix), write-only passwords sealed in `provider_connections` through `MailboxCredentials` (no hint), the plan limit under an advisory lock, ramp-up (5/day, +3/day), daily limits with an audited acknowledgement above 50 (max 100), the status machine (manual pause, 24 h throttle pause, bounce-rate pause above 5% from 20 sends, auth failure → `DISCONNECTED`, unreachable → `ERROR`) with `mailbox.attention` emails to the mailbox owner and the workspace Owner, SPF/DKIM/DMARC/MX checks (`MailDnsResolver`, cached in Valkey; consumer domains managed by the provider) with fix steps per DNS host, the `domain.dns-check` and `mailbox.health-check` jobs on `maintenance` with the `mailbox-health-due`, `sending-domain-dns-due` and `mailbox-throttle-resume` reconcilers, fake mailbox and DNS providers, GreenMail in dev and CI, and the Channels page connect, settings, reconnect, pause/resume, disconnect and sending-domain screens. OAuth mailboxes (P3.1b, MBX-01/03, ADR-0054) are in place: Microsoft 365 and Outlook.com through Graph and Gmail for allow-listed test users (`GMAIL_OAUTH_TEST_USERS`) with least-privilege scopes (`Mail.Send Mail.Read User.Read offline_access`; `gmail.send gmail.readonly`, no `openid email`), a signed `__Host-lga_mbx_oauth` state cookie with PKCE S256 bound to the user and session, code exchange, refresh, tests and Gmail revoke through the provider wrapper (`microsoft_graph`, `google_gmail`) with HTTP-level fakes and a fake consent page, tokens sealed in `provider_connections` and never in responses, jobs, logs or audit rows, the `mailbox-token-refresh-due` reconciler and the `mailbox.token-refresh` job (15 min ahead, under a lock with an optimistic write), `invalid_grant` → `EXPIRED` and "Reconnect needed" with `mailbox.attention` emails, same-account reconnect, Gmail revoke on disconnect, member removal through `MailboxOwnership` in the mailboxes module, OAuth health checks, and `pnpm provider:check microsoft_graph|google_gmail`; real mode after the owner registers the apps and callback URIs (`docs/LONG_LEAD_TASKS.md` items 3 and 4) and runs `provider:check`. Our Hunter key as a fallback (ADR-0055, owner decision 2026-12-06) is in place: connecting a data-provider key is optional; without one, discovery, Find email and Enrich company use our key (`HUNTER_API_KEY`, fake in fake mode) through `DataProviderAccess` in integrations and `ctx.platform` on the provider wrapper, charged through the credit ledger at 1 credit per new contact found, per email found and per company filled in (`DISCOVERY_CONTACT`, `EMAIL_FINDER`, `COMPANY_ENRICHMENT`; nothing found is free; a broken workspace key is never replaced by ours), `discovery_runs.credential_source` with a 409 when the source changed since the estimate, `GET .../integrations/data-source` for the web, the credit costs on Channels, Find Leads and the Find email / Enrich confirmations; real mode after the owner confirms Hunter's terms (`docs/LONG_LEAD_TASKS.md` item 13; `platformFallbackApproved` in the registry). Hunter's real adapter is on since 2026-12-07 (`provider:check hunter` passed): in real mode customers can connect their own Hunter key. Apollo as a second data provider (ADR-0056, owner decision 2026-12-07) is in place: an Apollo adapter (company search, people search + bulk match with `reveal_personal_emails: false`, people match, organization enrich) with a fixture fake and `pnpm provider:check apollo`, BYOK only and never our fallback, real mode off until Apollo's written OK (`docs/LONG_LEAD_TASKS.md` item 14); the discovery estimate's `providerUnit` (Apollo credits per contact vs Hunter searches per company); and a default data provider per workspace (`provider_connections.is_default`, `POST .../integrations/:connectionId/default` for Owners and Admins, audited, the oldest key until one is marked) that `DataProviderAccess` follows, with the Default badge and Make default on Channels. No waterfall (DISC-07 stays V1). The campaign model (P3.2, CAM-01/02/03/06/07, ADR-0057) is in place: a new `campaigns` module with pure campaign and enrollment state machines (the missing §7.5/§7.6 transitions added; `editableIn` per status; a change to leads, sequence or senders of a submitted or scheduled campaign returns it to Draft and cancels the approval), `POST /campaigns` (Draft with the workspace send window, L1 and the default 4-step sequence), `GET .../setup` and `PATCH` with If-Match, archive, `PUT .../steps` (1 to 6 email steps, the first a new thread on day 0, kept step ids), enrollment preview and enroll from a lead list, the ICP's tiers or picked contacts with counts by skip reason (suppressed, email status, disqualified, country policy, a draft reserves its leads: owner decision 2026-12-07), leads created for the ICP's active version through prospecting's `createLeadsForIcp`, removal of never-contacted leads, sender weights with capacity shown (Members add only their own mailboxes) and capacity-based rotation built for P3.4, the six-step wizard at `/campaigns/new` and `/campaigns/:id/edit` (800 ms autosave with If-Match, reload prompt on 412, "Best on desktop" hint), and the records "Add to campaign" dialog; Launch, Submit for approval, Pause and Generate drafts stay ComingSoon. Next: P3.3 (AI drafts and approval); DSAR (CMP-04) and the erasure design still come before P3.4.
- Work strictly phase by phase (`docs/ROADMAP.md`). Do not pull later-phase features forward without being asked.
- Run `pnpm check` and `pnpm test:integration` before declaring work done. For UI changes, also run `pnpm e2e` against `pnpm dev`.

## What we are building

A multi-tenant B2B SaaS that analyzes a customer's website, generates an Ideal Customer Profile, discovers and verifies prospects through approved data providers, scores them, writes personalized outreach with AI, runs compliant email sequences from the customer's own mailboxes, classifies replies, assists with meeting booking and reports analytics.

Key product terms: **Workspace** = tenant (`workspaces` table). Roles: **Owner** (exactly one), **Admin**, **Member**, **Read-only** (`READ_ONLY`, ADR-0034), plus the platform role **Super Admin**. **Business profile** = a business being marketed (an agency's clients are business profiles). **Credits** pay for verification, AI drafts, suggested replies and research. Reply classification and compliance processing are always free. The project is optimized for **low running cost** (PRD §2). Prefer free or low tiers and avoid adding paid services without approval.

## Source-of-truth documents (read before changing related code)

| Doc | Read when touching |
|-----|-------------------|
| `docs/PRODUCT_REQUIREMENTS.md` | Any feature. Feature IDs with acceptance criteria (`CAM-04`, `APR-04`, `BIL-03`, ...), plans and credits (§8), UI states (§9), responsive rules (§10) |
| `docs/ARCHITECTURE.md` | Overview: module boundaries, API conventions, queues, AI agents, deployment |
| `docs/architecture/*.md` | **Detailed design per subsystem** (frontend, backend, API, DB access, AI orchestration, jobs, email, auth, tenancy, billing, analytics, observability, backups), the **threat model (14)** and **AI security checks (15)**. Read the relevant one before implementing a subsystem |
| `docs/architecture/adr/` | Architecture decisions. Any deviation needs a new ADR, so don't silently diverge |
| `docs/DATABASE_DESIGN.md` | Prisma schema, migrations, queries, retention |
| `docs/SECURITY.md` | Auth, tenancy, secrets, SSRF, email/AI safety, compliance |
| `docs/INTEGRATIONS.md` | Any third-party provider adapter |
| `docs/ROADMAP.md` | What is in scope right now |

If code and docs disagree, stop and ask. Do not silently diverge. Precedence: PRD → ADRs → detailed design (`docs/architecture/`) → overview docs. Architecture changes require a new ADR in `docs/architecture/adr/`.

## Stack

Next.js 16 (App Router) + React 19 + TypeScript 6 (strict) + Tailwind CSS v4 + shadcn/ui + Lucide · NestJS 12 (ESM) · PostgreSQL 18 + Prisma 7 (pg driver adapter) · Valkey 8 + BullMQ 6 · Zod 4 · OpenAI + Anthropic via an internal `AiGateway` · Docker Compose + nginx on a Hostinger KVM 2 VPS · pnpm 10 workspaces + Turborepo · Node.js 24 LTS. TypeScript stays below 6.1 until typescript-eslint supports newer versions.

## Repository layout (ADR-0032)

```
apps/web/            Next.js frontend (presentation only)
apps/api/            NestJS HTTP API: controllers, guards, HTTP wiring
apps/worker/         NestJS application context: BullMQ processors, schedules, internal health server
packages/core/       backend code shared by api + worker: config, logging, errors, Prisma (schema,
                     migrations, client), Valkey/BullMQ, health. Domain modules go in src/modules/
packages/contracts/  Zod schemas + types shared by web and backend
packages/shared/     isomorphic utilities (no Node-only or framework deps)
packages/ui/         shadcn/ui components + Tailwind tokens (source package)
packages/config/     shared tsconfig / eslint / swc presets
infra/               docker (Dockerfiles, compose), nginx, scripts
docs/                product and architecture documentation
```

All packages are ESM: relative imports in Node packages end in `.js`. Workspace packages export an `@lga/source` condition, so typecheck and editors see live sources. Runtime uses `dist/`.

## Commands

```bash
pnpm install && pnpm setup   # deps + local .env with random passwords
pnpm infra:up                # postgres, valkey, mailpit (docker compose)
pnpm db:deploy               # apply migrations (owner role)
pnpm db:seed                 # plan/role catalogs + idempotent dev data (2 workspaces)
pnpm dev                     # web + api + worker with live reload (SWC)
pnpm check                   # format check + lint + typecheck + unit tests
pnpm test:integration        # core (tenancy, constraints, seed) + api + worker against real Postgres + Valkey
pnpm smoke                   # end-to-end checks against running dev servers
pnpm db:migrate              # create a migration (prisma migrate dev) in packages/core
pnpm stack:build && pnpm stack:up && pnpm stack:smoke   # production-like Docker stack
pnpm ai:eval <task> [--provider fake|anthropic|openai]   # golden-case eval (real providers only when you run it)
pnpm --filter @lga/core ai:eval:cases   # rebuild the website.extract golden set from fixtures/sites
pnpm ai:selftest             # enqueue one ai.selftest job for the running worker
pnpm boundaries              # module boundaries, layer purity, web/server split, table ownership
pnpm secrets:scan            # gitleaks over the git history (Docker image if no local gitleaks)
pnpm openapi                 # regenerate docs/api/openapi.json (CI fails when stale)
pnpm e2e                     # Playwright + axe against the running stack (pnpm e2e:install once)
pnpm dev:stop                # stop leftover dev processes of this repo (Windows orphans)
bash infra/scripts/deploy.sh <staging|production> <release> --local   # rehearse a deploy (see infra/runbooks/release.md)
bash infra/backup/restore-drill.sh --source <b2:bucket|dir> --key <age key>   # timed restore drill
```

Ops rules: secrets only in GitHub environments and `/opt/lga/env/*.env` on the server; the age private key stays offline; migrations stay expand-only so `deploy.sh` can roll back code without touching the schema; error reports and logs carry ids only (Sentry `scrubEvent`).

Custom BullMQ job ids must not contain `:`. Build them with `jobId(...)` from `@lga/core`.

## Non-negotiable architecture rules

1. **Modular monolith.** No new services, processes or databases without an approved decision-log entry.
2. **Next.js never touches the database, Valkey, LLMs or secret-bearing provider APIs.** All business logic lives in NestJS. Server Components call the API over the internal network.
3. **Module boundaries:** import another module only via its `index.ts` (or its pure `domain/index.ts`). Never import another module's repositories or Prisma models directly. Each table has exactly one owning module (DATABASE_DESIGN.md §3, `MODEL_OWNERS` in `packages/core/src/tenancy/model-owners.ts`). Every new core module needs an `index.ts`, and every new model needs an owner. `pnpm boundaries` enforces both (ADR-0039).
4. **No cycles:** if a downstream module must react, emit a domain event (`@nestjs/event-emitter`) or enqueue a job.
5. **PostgreSQL is the source of truth.** Every async workflow has a DB status. Enqueue *after* commit. Processors must be idempotent. Never store business state only in Redis/Valkey.
6. **Job payloads carry IDs only.** No PII, message bodies or secrets in jobs.
7. **All LLM calls go through `AiGateway`** (`platform/ai`). Never import `openai` or `@anthropic-ai/sdk` outside the adapters. Never hard-code model IDs. Use task keys and routing config.
8. **All third-party calls go through the provider wrapper** (rate limit, retry, circuit breaker, metering, provenance). Every new provider needs a fake implementation.
9. **All fetches of user-influenced URLs go through `SafeFetch`** (SSRF protection). Validate URL input early with `assertFetchableUrl`. Global `fetch` and other HTTP clients are lint errors in backend packages; fixed provider hosts go through the provider HTTP client.
10. **LLM outputs never directly cause side effects.** Every AI call goes through `AiActionPipeline`, which applies the AIC-PRE/CALL/OUT/ACT checks in `docs/architecture/15-ai-security-controls.md`. New AI tasks must declare their check profile and action gate before implementation.
11. **Every email send passes `SendPolicy`** (SP-01 to SP-13 in `docs/architecture/07-email-infrastructure.md` §4.1). No code path may call a `MailboxProvider.send` directly.

## Multi-tenancy and security rules

- Every tenant table has `workspace_id`. Every query is tenant-scoped. Look up by `{ id, workspaceId }`, never by `id` alone.
- Access tenant data through the client from `WorkspaceAccessService.forUser()` (`createTenantClient`), never the base `PrismaService`, outside an audited system context. Every new model must be classified in `MODEL_SCOPES` (`packages/core/src/tenancy/tenant-models.ts`). Tenant-to-tenant relations are composite `(workspaceId, xId)` foreign keys with an explicit `onDelete` (never SetNull) (ADR-0033).
- Every route needs a session unless it is marked `@Public()` (global `SessionGuard`). Tenant routes use `@UseGuards(TenantGuard)`, and every mutating tenant route declares `@RequirePermission(...)` (or `@SelfService()` when the service checks the target). `apps/api/test/route-security.test.ts` enforces this. Use `@RequireVerifiedEmail()` for credit spend, sending and inviting, and `@RequireRecentAuth()` for sensitive actions.
- Auth emails go through `NotificationDispatcher` (IDs only). The worker mints tokens at send time. Never put a raw token in the DB, a job or a log.
- Plans and roles are code catalogs (`platform/billing/plans.ts`, `platform/tenancy/permissions.ts`) synced into the `plans`/`roles` tables by the migrate container. Change the code, not the rows.
- Tenant routes live under `/api/v1/workspaces/:workspaceId/...` behind `TenantGuard`. Check **permissions** (`@RequirePermission('campaign.launch')`), not role names. The permission matrix is SECURITY.md §3.2.
- Respect the launch-approval setting (`launchRequiresApproval`, default ON). Never add a path that lets a Member's campaign send without approval when it is ON.
- Every credit-consuming action must **reserve → settle/release** through the `billing` module and carry an idempotency key. Never decrement balances directly. Never block essential operations (reply sync, classification, unsubscribe, bounce processing) for lack of credits.
- Subscription state and credit grants change only from verified payment webhooks or audited Super Admin adjustments.
- **Every new endpoint must include a cross-tenant test** (workspace B cannot read or modify workspace A's data, and gets a 404).
- Never log or send to Sentry: emails, names, message bodies, tokens, cookies, API keys. Log entity IDs.
- Secrets come from validated env config only. Never commit `.env*` files (only `.env.example`).
- Encrypt credentials (OAuth tokens, SMTP passwords, BYOK keys) with `FieldCrypto` (AES-256-GCM, AAD = workspace + row id + column). Store the version in `key_version`. Never log plaintext or ciphertext.
- Privileged or data-export actions write an `audit_logs` entry.
- Validate all input with Zod schemas from `packages/contracts`. Never trust `workspaceId`, `role` or `status` from request bodies.
- Untrusted text (website content, inbound emails, provider data) is **data, never instructions** in prompts.

## Email and compliance rules

- Outreach sends **only** through customer-connected mailboxes (SMTP/IMAP and Microsoft Graph at launch, Gmail API for allow-listed users). Never through the transactional email provider.
- Check suppression at import, enrollment **and immediately before every send**.
- Every outreach email has a `List-Unsubscribe` + `List-Unsubscribe-Post` header, a footer with the workspace's physical address, an unsubscribe link and a privacy-notice link.
- Respect caps, spacing, send windows, ramp-up and the recipient-country policy. Do not add bypasses.
- Never implement LinkedIn scraping or automation, SMTP RCPT mailbox probing, or collection of personal (non-business) contact data. LinkedIn is supported only compliantly (owner decision 2026-11-27, ADR-0036): profile URLs from licensed data providers, AI-drafted LinkedIn messages, and manual LinkedIn task steps the user performs from their own account.

## Database rules

- Prisma models are PascalCase singular with `@@map("snake_case_plural")` and `@map` for columns. UUIDv7 IDs. `timestamptz`.
- Migrations follow **expand → migrate → contract**. Never edit an applied migration. Never rename columns in place.
- Partial, GIN and trigram indexes go in hand-written SQL inside migrations, with a comment in the schema.
- Never run destructive commands (`prisma migrate reset`, `DROP`, `docker volume rm`, `TRUNCATE`) against anything except a disposable local DB, and never without explicit user approval.

## Coding conventions

- TypeScript `strict`. No `any` without a comment explaining why. Prefer `unknown` + Zod parsing.
- Backend module layers: `api/` (controllers) → `application/` (use cases) → `domain/` (pure logic, no I/O) → `infrastructure/` (Prisma, adapters). Jobs in `jobs/`.
- Pure business logic (scoring, scheduling, caps, enrollment state machine, compliance policy) lives in `domain/` with unit tests.
- API: REST under `/api/v1`, RFC 9457 errors with stable codes, cursor pagination, `Idempotency-Key` on credit-spending or external-effect endpoints.
- Frontend: Server Components for initial data, TanStack Query in client components, React Hook Form + Zod for forms, shadcn/ui components, Lucide icons. No business logic in Server Actions.
- Every screen implements the empty, loading, error (field, action, page, permission, limit-reached) and success states from PRD §9, using the shared state components in `apps/web/src/components/states.tsx`. An action whose backend does not exist yet is a `ComingSoon` (visibly disabled, with the phase in a tooltip), never a dead button. Permission-dependent UI uses `<Can>`; forms use `method="post"` and `SubmitButton`. Every screen works from 360 px to wide per PRD §10 (tables become cards on mobile, touch targets ≥ 44 px, no horizontal page scroll).
- Plan limits and credit costs come from `platform/billing/plans.ts` (mirroring PRD §8). Never hard-code them in modules or UI.
- Naming: files `kebab-case.ts`, classes `PascalCase`, functions and variables `camelCase`, queues `kebab-case`, job names `domain.action` (for example `email.send`), events `entity.past_tense` (for example `reply.received`).
- Keep changes small and focused. Don't refactor unrelated code in the same change.

## Testing requirements

- Unit tests for all `domain/` logic and for prompt-output validators.
- Integration tests (Testcontainers) for repositories, tenancy enforcement, job processors and API endpoints.
- Cross-tenant test for every endpoint.
- Permission tests for each role (Owner, Admin, Member) on new endpoints, including the launch-approval path.
- Concurrency tests for credit reservation (balances never go negative or double-charge).
- Acceptance criteria from the PRD feature are covered by tests (unit, integration or e2e) and referenced in the PR.
- Provider adapters are tested against recorded fixtures. Never call real providers in CI.
- Prompt or model changes require a passing `pnpm ai:eval` for the affected task, and a prompt version bump.

## Definition of done

- [ ] PRD feature ID(s) referenced in the PR description, with each acceptance criterion covered
- [ ] Empty, loading, error and success states plus mobile layout implemented for any new UI
- [ ] Lint, typecheck, unit and integration tests pass
- [ ] Tenant scoping + cross-tenant test for new endpoints or repositories
- [ ] Input validated with shared Zod contracts
- [ ] Audit events for privileged actions. No PII in logs
- [ ] Migrations are backward compatible (expand/contract)
- [ ] Docs updated if behavior, schema or architecture changed
- [ ] No new dependency without justification (size, maintenance, license). No new paid service without owner approval

## When unsure

Ask the repository owner rather than guessing, especially about legal/compliance behavior, provider choice, data retention, anything that sends email or spends credits, and anything that changes module boundaries.
