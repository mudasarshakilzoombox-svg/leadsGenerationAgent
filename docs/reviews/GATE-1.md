# Gate 1 review: end of Phase 0 (Foundations)

- **Reviewed:** 2026-11-29, on branch `review/gate-1` (stacked on `feat/prod-ops`, which contains
  P0.1–P0.6; 11 commits ahead of `main`, **none merged yet**).
- **Criteria:** ROADMAP Phase 0 exit criteria and §3 Gate 1, SECURITY §15, the prompt pack's
  Gate 1 checklist.
- **Verdict:** **not yet passable.** The code and conventions are ready. Three criteria need the
  owner: the first real deploy through CI, the provider decisions, and convention sign-off.
  The review found and fixed four deploy defects (below), so the deploy path is now much safer
  than it was at the end of P0.6.

## 1. Exit criteria

| # | Criterion | Result | Evidence |
|---|---|---|---|
| 1 | Sign up, verify email, create workspace, invite, change roles, transfer ownership, with correct permissions | **PASS** | Run in a real browser on 2026-11-29 (`pnpm dev`, fake integrations). Details in §2. Plus API integration suites: RBAC matrix, cross-tenant 404s, recent-auth |
| 2 | CI deploys via the staging stack to production | **NOT MET: needs the owner's server** | Pipeline built (`.github/workflows/release.yml`, `infra/scripts/deploy.sh`). Rehearsed on real containers (§3). Never run on GitHub or a VPS: needs `docs/OPS_SETUP.md` steps 1–6 |
| 3 | A worker job calls `AiGateway` and records cost | **PASS** | `apps/worker/test/integration/ai-selftest.int.test.ts` runs `ai.selftest` through BullMQ with the fake provider and asserts an `ai_runs` row with tokens and cost (green on 2026-11-28) |
| 4 | A backup is restored into a temporary container | **PASS (local); B2 pending** | Drill run 2026-11-29: fresh backup of the dev database (385 KB, age-encrypted). The drill restored it into a throwaway PostgreSQL 18 in **10 s (28 s total)** against an 8 h RTO, and migration plus 10 row counts matched (`infra/runbooks/restore-log.md`). Repeat against B2 after OPS_SETUP step 7 |
| 5 | Conventions reviewed and approved | **Ready for owner sign-off** | §4 |
| 6 | Primary LLM chosen from the eval | **Decision needed** | §5 |
| 7 | First BYOK data provider and the verifier chosen | **Data provider decided: Hunter** (owner, 2026-12-01; adapter in P2.3, ADR-0047, live check pending). Verifier decided: MillionVerifier, Bouncer as fallback (owner, 2026-12-04; adapter in P2.6, ADR-0050, live check pending) | §5 |

## 2. Browser run of the account and team flows (criterion 1)
Run step by step in one headless Chromium session:
1. **Sign up** (name, work email, password, terms). The verification email arrived in Mailpit
   ("Confirm your email…"), and its link verified the account and opened "Create your workspace".
2. **Create workspace** "Gate Review Co": it landed on `/gate-review-co`, with the Team tab showing
   the Owner.
3. **Invite** a second address as Admin: the invitation was listed as pending (expires in 7 days,
   Resend/Revoke) and emailed.
   - The invitee signed up in a separate browser and verified.
   - The invitation page named the masked address and the required account.
   - **Accept** put them on the workspace as Admin.
4. **Change role** Admin → Member → Admin: each change showed after a reload.
5. **Transfer ownership** with "Make Owner":
   - A confirmation named the consequences.
   - The first attempt returned 403 `REAUTH_REQUIRED` (by design), and the password dialog
     appeared.
   - After re-authentication: new Owner = invitee, old Owner = Admin.
   - No page errors. The only console error is that intended 403.

## 3. Deploy pipeline rehearsal and the defects it found (criterion 2)
Real containers, `deploy.sh --local`, images built from this code on 2026-11-28:

| Scenario | Result |
|---|---|
| Staging deploy | Migrate + seed, all healthy, smoke green, staging stopped: 84 s |
| Production deploy | Live: 51 s |
| **Migration really fails** (a migrate image that exits 1) | Stops in 6 s **before touching the app**; the previous release keeps serving; exit 1 |
| Forced health failure (5 rounds) | **5/5** rolled back automatically to the previous release, healthy, exit 1 |
| Normal upgrade | Live, 43 s |

**Defects found and fixed during this review:**
1. **Failed migrations were ignored** (found 2026-11-29, commit 5a500d6). `rollout` ran inside
   `if`, where bash disables `set -e`. The new code started, the deploy printed "live" and exited
   0. Every step now fails explicitly, and rollback never migrates (Prisma refuses after a failed
   migration).
2. **502 after rollback with every container healthy** (58a5c0f). nginx kept the old IP of
   recreated containers. Fixed with upstream `resolve` (Docker DNS, 5 s), an nginx reload after
   each rollout, and a smoke check that retries through nginx for 60 s.
3. **nginx on the VPS could never start** (58a5c0f). The custom command in `compose.vps.yml`
   skipped the image's template rendering, so `site.conf` did not exist. Now verified with test
   certificates:
   - HTTP redirects to HTTPS, and the ACME path is served;
   - the app domain sends HSTS and the security headers;
   - the links domain serves only `/u/`;
   - unknown host names are rejected at the handshake;
   - each name gets its own certificate, and the reload loop runs.
4. **Smoke judged too early.** It was a single attempt and could catch nginx mid-switch. Fixed
   in the same commit as 2.

**Observed, not explained:**
- One upgrade attempt failed because `api` stayed unhealthy past Compose's dependency wait. The
  script correctly rolled back.
- Minutes later Docker Desktop restarted itself, with 0.2 GB of RAM free on this 8 GB laptop.
  Memory pressure is the likely cause, but it is unproven. Watch for it on the 8 GB VPS (the
  memory alerts are in place).

**Still never executed:**
- the GitHub release workflow (the pinned Trivy action tag is unchecked);
- certbot issuance and renewal;
- `bootstrap-server.sh` on a real server (dry run only);
- Backblaze B2 (and whether rclone can upload with a write-only key);
- Grafana Cloud shipping and the alert imports;
- browser-side Sentry;
- CI on GitHub for P0.5/P0.6.

## 4. Conventions (criterion 5)

| Check | Result | Evidence |
|---|---|---|
| Module boundaries | **PASS** | `pnpm boundaries`: 386 modules, 1,433 dependencies, 0 violations; table ownership clean (8 documented exemptions) |
| Migrations expand/contract | **PASS** | 6 migrations, each committed once and never edited. The only drops (3 indexes and a check constraint in `20261126190000_tighten_constraints`) predate any deployment, and no column or table is ever dropped. Rollback never migrates |
| Cross-tenant test for every endpoint | **PASS** | All 32 tenant routes in `docs/api/openapi.json` have an explicit 404 test (dashboard 20, workspace root 4, members/transfer 4, invitations 4) |
| Permission tests per role | **GAPS** | RBAC matrix covers view, members, invitations list, role change, invite and transfer per role. Missing: invitation **resend/revoke** per role, and workspace **restore** for Member and Read-only (only Admin is tested). The routes declare permissions, so this is missing proof, not a known hole |
| Quality gates | PASS | ADR-0039: boundaries, gitleaks, OpenAPI drift, Playwright + axe |
| Regression on this branch | **PASS** | 2026-11-29, after the deploy fixes: `pnpm check` (666 unit tests) and `pnpm test:integration` (226 tests against real Postgres and Valkey), both exit 0 |

## 5. Decisions needed from the owner
1. **Primary LLM provider.** You chose OpenAI (2026-11-27). The only eval task today is
   `system.selftest`, which proves plumbing, not quality.
   - **Recommendation:** confirm OpenAI provisionally, and make the real choice in P1.1 with the
     20+ case `website.extract` golden set, running it on OpenAI (and Anthropic if you add a
     key) with `pnpm ai:eval`.
   - **Update 2026-11-29 (P1.1):** the 20-case `website.extract` golden set passed **20/20** on
     OpenAI `gpt-6.2-sol`: 138/140 fields accurate, 0 hallucinated offerings, US$0.18 for the set
     (`docs/reviews/evals/website.extract-v1-openai-2026-11-29.json`, ADR-0041). This supports
     confirming OpenAI. Anthropic was not run (no key).
   - **Update 2026-11-30 (P1.3):** `icp.generate` golden set on OpenAI: 17/20 cases, mean
     about 4.1/5 (gate ≥ 4), about 23 s per generation, US$0.33
     (`docs/reviews/evals/icp.generate-v1-openai-2026-11-30.json`, ADR-0042).
2. **First BYOK data provider and email verifier.** Vendor pages were read on 2026-11-29.
   "Third-party" means the price came from a review site, not the vendor, so confirm it in the
   vendor dashboard before committing.

   | Data provider | API on | Cost per 1,000 credits | Terms that matter for us |
   |---|---|---|---|
   | **Hunter.io** | Every plan, including Free | $24.50 (Starter) → $11.96 (Scale), $8.36 on annual Scale | ToS §4 explicitly covers "use of the API through a third-party product". DPA included, customer is an independent controller. No storage or AI clause |
   | Apollo.io | Conflicting: the docs say all plans, the pricing page says Custom only | Not computable from Apollo's pages (~$19.60 per a third-party figure) | ToS §3(g)(i)(1): may not "provide access to any API to a third party". No AI training on the data |
   | Snov.io | Starter and up | $39 → $7.38 | Credits expire every 30 days on monthly plans. No resale of extracted data. No clause on third-party API use |
   | People Data Labs | Pro (Free hides emails) | ~$280 | No "programmatic access" for third parties, no generative-AI training (secondary source; the agreement page did not render) |

   | Verifier | Per 1,000 at 10k | Per 1,000 at 100k | Credits expire | Notes |
   |---|---|---|---|---|
   | **MillionVerifier** | ~$3.90 (third-party) | ~$1.49 (third-party); vendor shows 50k for $89 | Never | Catch-all checks included, refunds unverifiable emails, DPA on every plan |
   | Bouncer | $6.00 | $4.00 | Never | EU-hosted, results deleted after 60 days, DPA |
   | NeverBounce | ~$5.00 (third-party) | ~$4.00 (third-party) | After 12 months | Catch-alls returned as unverifiable |
   | ZeroBounce | ~$12.90 (third-party) | ~$6.49 (third-party) | Unless subscribed ($99/mo) | Catch-all scoring costs extra |

   - **Recommendation: Hunter.io as the first data provider.** It is the only candidate whose
     terms clearly allow API use through a third-party product such as ours.
     - **Risk:** coverage. Hunter is strongest from a known domain, and its people-search
       (Discover) filters are paid-only.
     - **Apollo** has richer data but needs a written answer from Apollo on §3(g)(i)(1) and on
       which plans include the API before we build an adapter for it.
     - **Update 2026-12-07 (owner):** the Apollo adapter is built against fixtures with real mode
       off (ADR-0056). Asking Apollo for the written answer is `docs/LONG_LEAD_TASKS.md` item 14.
   - **Decided 2026-12-04 (owner): MillionVerifier as the verifier**, with Bouncer as the fallback
     (ADR-0050). The original recommendation: it is
     the only one at or under the $4 per 1,000 target at 10k, and its credits never expire.
     - **Risk:** its 10k and 100k prices are third-party snapshots, and its catch-all accuracy
       is less proven.
   - For every provider, turn off training on customer data in the OpenAI account, since
     provider fields will reach prompts.
3. **Merge strategy.** Seven stacked branches are unmerged. Recommendation: one PR from
   `review/gate-1` to `main`, so CI (including e2e and secrets) runs on everything once.
4. **Server.** Complete `docs/OPS_SETUP.md` so criterion 2 can be met.

## 6. Prioritised fix list
1. **(Owner)** OPS_SETUP steps 1–6, then push `v0.1.0`. This closes criterion 2 and proves the
   still-unexecuted parts in §3.
2. Add the missing role tests: invitation resend/revoke × 4 roles, and restore × Member/Read-only.
   Small, test-only change.
3. Pin `nginx:stable-alpine` to a version (SECURITY §11.2 asks for pinned tags; `resolve` needs
   ≥ 1.27.3).
4. Check the Trivy action tag in `release.yml` before the first tag push.
5. After the first real release: run the drill against B2, send a Sentry test event
   (`dist/scripts/sentry-test.js`), and import the Grafana alert rules.

## 7. Risks
- **Deploy path**, until it has run once for real on GitHub and a VPS. It held up under
  rehearsal only after four fixes in this review.
- **8 GB host memory.** Docker restarted under pressure during this review. Staging must stay off
  outside release windows.
- **Backups and the offline age key:** losing the key loses every backup, so OPS_SETUP step 8
  requires two copies.

**Signed off by:** _pending (owner)_
