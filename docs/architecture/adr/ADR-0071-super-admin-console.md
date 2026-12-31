# ADR-0071: Super Admin console, two-step sign-in and support access

- **Status:** Accepted · **Date:** 2026-12-31
- **Implements:** PRD SA-01 to SA-06, CMP-06, AUTH-07 AC3; P6.1.
- **Amends:** 08-authentication §9 and §10, 03-api, SECURITY §3.4, DATABASE_DESIGN §5.1, ADR-0038
  (Bull Board guard), ADR-0062 (admin routes in staging and production).
- **Owner decisions (2026-12-31):**
  1. The support view shows **everything a Read-only member sees**, contacts and conversations
     included, plus Billing and the audit log. Exports and data requests stay closed.
  2. Write mode allows **safe fixes only**: settings, businesses, ICPs, contacts and draft campaigns.
  3. The Owner is told **in the app and by email**, once per support session, with the reason.
  4. The customer's **audit log page** (CMP-06) is built now.

## Context
The admin API refused everyone in staging and production, because Super Admins had no second factor.
The platform was run over SSH with the worker CLI, and there was no way to look at a customer's
problem without database access.

## Decision

### 1. Two-step sign-in (`modules/identity`, `MfaService`)
- TOTP (RFC 6238, SHA-1, 6 digits, 30 s, one step of drift), written with Node's crypto and tested
  with the RFC's vectors. The secret is sealed with `FieldCrypto`. `last_used_step` makes a code work
  once.
- Ten recovery codes, shown once, stored as argon2id hashes, each used once.
- A correct code **replaces the session token** and is valid for 12 hours (`sessions.mfa_verified_at`).
  It also counts as the recent confirmation, so accounts without a password can confirm changes.
- Five wrong codes in 15 minutes lock the check for the rest of that window. Setup, reset and the use
  of a recovery code are emailed.
- Lost phone and codes: `admin:mfa-reset --user <email>` in the worker CLI removes the factor and signs
  the person out everywhere.
- The QR code is drawn in the browser with `uqr` (MIT, no dependencies, 79 kB unpacked).

### 2. One rule for everything under admin
- `platformAdminDecision` (pure): role, then address, then the check from the last 12 hours. The
  console API (`@PlatformAdmin()`), Bull Board and support access all use it, in every environment.
- Wrong role or address: 404. The right person without a fresh code: 403 `MFA_REQUIRED`, so the page
  can ask. An empty allowlist means nobody.
- `ADMIN_IP_ALLOWLIST` takes addresses and CIDR ranges. `0.0.0.0/0` and `::/0` are refused.
- nginx applies the same setting to `/admin`, `/api/v1/admin` and `/admin/queues`
  (`infra/nginx/30-admin-allowlist.sh`, when the container starts). It fails closed. The API stays the
  authority. Server Components forward the visitor's address, which the API trusts from the private
  network only.

### 3. The console
- Lists show workspace names and numbers, never contacts or messages.
- Every change needs a reason (turning a kill switch off needs a confirmation only), a recent
  confirmation and an audit entry in the platform log and, if it concerns a customer, in theirs.
- `CreditsService.adjust` works under the workspace's credit lock with an idempotency key. Added
  credits expire after 12 months unless a date is given. A removal never goes below zero or into
  reserved credits. Both appear in the Owner's credit history with the reason (`usage_ledger.note`).
- `EntitlementService.setCustomLimit` and `clearCustomLimit` write `entitlements` (`OVERRIDE`).

### 4. Support access (`SupportAccess`, table `support_sessions`)
- `POST /admin/impersonations` creates a session of its own with its own cookie
  (`__Host-lga_support`, `SameSite=Strict`), for one workspace and 30 minutes. One per Super Admin.
- Every request reads it from the database and applies the rule of §2 again. Signing out ends it.
- `WorkspaceAccessService.forSupport` builds access for that workspace: Read-only permissions plus
  `audit.view`. There is no membership row, so seats and member lists do not change. Other workspaces
  are a 404, also when the admin is a member of them.
- **Default deny in the global `SessionGuard`:** in support view every request that is not a GET is
  refused. `@NotInSupport()` also refuses a GET with an effect (the sign-in OAuth start). Exports and
  data requests need permissions that support access does not have.
- Write mode: typing the workspace name opens the routes marked `@SupportWritable()` for 10 minutes.
  A test holds the full list, so a new route stays closed until someone decides.
- An edit in write mode never spends credits or sends: automatic verification and research do not
  start, and only campaigns in Draft can be changed.
- Changes are recorded as `SUPPORT`. The customer sees "Support", never the name of the person; the
  platform log has it. `support-sessions-expired` records the end of sessions nobody ended.

### 5. The customer's audit log
- `GET /workspaces/:id/audit-log` for `audit.view` (Owner and Admin), filtered by topic, person and
  whole days in the workspace's time zone.
- `AUDIT_ACTIONS` in contracts holds a sentence for each action. `AuditService.record` takes only an
  `AuditAction`, so an action without a sentence does not compile.

## Differences from 08-authentication
| Design | Built | Why |
|---|---|---|
| Impersonation columns on `sessions` | A `support_sessions` table; the columns stay unused | The admin stays signed in as themselves, and the row is the history |
| One session cookie | Two cookies | Ending support never touches the sign-in |
| Allow-list of `*.read` permissions | Every write is refused unless its route is marked | New routes are closed by default |
| "Explicitly confirmed" write mode | Typing the workspace name | Shows which customer is being changed |

## Consequences
- Before the first use the owner sets the allowlist, makes one account Super Admin and sets up an
  app (OPS_SETUP step 12). The worker CLI keeps working without any of that.
- A changing home address needs a range or a server change. SSH is the way in when it is wrong.
- A leaked session cookie alone opens neither the console nor support access.
- Two-step sign-in for customers (AUTH-07) can reuse `MfaService`; it is V1.
