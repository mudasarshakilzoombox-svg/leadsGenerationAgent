# Long-lead external tasks

Setup work outside the codebase that takes days or weeks: reviews, verifications, accounts and
legal drafting. Start these early. The app works in fake mode (`INTEGRATIONS_MODE=fake`) until
they are done. Values go in the server's `.env`, never in the repository.

**Owner:** "You" means the product owner. **Status:** Not started, In progress, Waiting on
third party, or Done. Statuses below are as known to the repository on 2026-11-30, so update
them as you go. "Start by" follows ROADMAP.md (Gantt "Long-lead") and INTEGRATIONS.md §11.

| # | Task | Needed for | Owner | Lead time | Start by | Status |
|---|---|---|---|---|---|---|
| 1 | Google sign-in OAuth client ([below](#google-sign-in-auth-03)) | AUTH-03 (Google sign-in) | You | 1 hour (no review for basic scopes) | Phase 1 | Not started |
| 2 | Google brand verification of the consent screen ([below](#google-brand-verification-and-gmail-oauth-app-in-testing-mode)) | Google sign-in shows your name and logo | You | A few business days after you submit; needs items 7 and 8 first | Phase 1 | Not started |
| 3 | Gmail OAuth app in **testing mode** for design partners ([below](#google-brand-verification-and-gmail-oauth-app-in-testing-mode)) | MBX-03 (Gmail API mailboxes for allow-listed users, AD-20; built in P3.1b, ADR-0054) | You | 1 hour, no review in testing mode | Phase 1 | Not started |
| 4 | Microsoft Entra app registration ([below](#microsoft-sign-in-auth-03)) | AUTH-03 (Microsoft sign-in), MBX-01 (Graph mailboxes, built in P3.1b, ADR-0054) | You | 1 hour | Phase 1 | Not started |
| 5 | Microsoft publisher verification ([below](#microsoft-entra-publisher-verification)) | Users in other Microsoft 365 tenants can consent to the app | You | 1–3 weeks, including the Partner Program ID | Phase 1 | Not started |
| 6 | First data-provider and verifier accounts ([below](#first-data-provider-and-email-verifier)) | DISC-01, VER-01 (Phase 2) | You (decision), then engineering for the adapter | Days; longer if the vendor needs a sales call | Phase 1 | Waiting on your decision (GATE-1 §5) |
| 7 | Product domain, links domain and Cloudflare DNS ([below](#domains-and-cloudflare-dns)) | Production, brand verification, unsubscribe links | You | 1 day; DNS changes can take up to 48 hours | Phase 1 | Not started |
| 8 | Legal drafts (ToS with subscription and credit terms, AUP, Privacy, DPA, sub-processors) reviewed by counsel ([below](#legal-documents)) | Brand verification (privacy link), billing, launch | You and counsel | Weeks (ROADMAP plans 6) | Phase 1 | Not started |
| 9 | Transactional email domain: SPF, DKIM, DMARC, and SES production access or Resend ([below](#domains-and-cloudflare-dns)) | Invites, resets and alerts reach inboxes | You | Days (SES production access is a support review) | Phase 0 | Not started |
| 10 | Production setup: VPS, DNS, TLS, GitHub environments, B2 and age key, Sentry, Grafana Cloud, UptimeRobot ([OPS_SETUP.md](OPS_SETUP.md)) | First production release (Gate 1 criterion 2) | You | 1–2 days | Phase 0 | Not started |
| 11 | Stripe account, Stripe Tax and the sandbox run ([OPS_SETUP.md](OPS_SETUP.md) step 11) | BIL-01 to BIL-06 (built in P5.2, ADR-0069); real payments stay off until the run passes | You, then engineering to switch live keys on | 1 hour for the sandbox; days for Stripe's account check | Phase 5 | Not started |
| 12 | Gmail restricted-scope verification and the CASA assessment | Gmail API for everyone (V1, deferred by AD-20) | You | 4–8 weeks, paid assessment | V1 | Later |
| 13 | Our own Hunter key for workspaces without one ([below](#our-own-hunter-key-adr-0055)) | Discovery, Find email and Enrich company without a customer key (ADR-0055) | You, then engineering to switch on the real adapter | Days; longer if Hunter needs a sales call | Phase 3 | Not started |
| 14 | Apollo's written OK and an Apollo key for the live check ([below](#apollo-as-a-second-data-provider-adr-0056)) | Customers' own Apollo keys in real mode (ADR-0056) | You, then engineering to switch on the real adapter | Days to weeks (Apollo may need a sales or legal contact) | Phase 3 | Not started |

## Google sign-in (AUTH-03)

1. In [Google Cloud Console](https://console.cloud.google.com/), create (or pick) a project for the product.
2. **OAuth consent screen:** User type *External*. App name, support email, logo (optional), app domain and privacy policy URL. Scopes: only `openid`, `email` and `profile`. These are not sensitive, so no Google review is needed.
3. **Credentials → Create credentials → OAuth client ID → Web application.**
   - Authorized redirect URI (exact): `https://<your-app-domain>/api/v1/auth/oauth/google/callback`
   - For local testing with real Google, also add `http://localhost:3300/api/v1/auth/oauth/google/callback`.
4. Put the client ID and secret in the server `.env`:
   ```
   GOOGLE_OAUTH_CLIENT_ID=...
   GOOGLE_OAUTH_CLIENT_SECRET=...
   ```
5. Set `INTEGRATIONS_MODE=real` on that server. The "Continue with Google" button appears once both values are set.

Sign-in never requests Gmail access. Mailbox access is a separate client and consent (MBX-03, item 3).

## Microsoft sign-in (AUTH-03)

1. In the [Microsoft Entra admin center](https://entra.microsoft.com/), go to *App registrations → New registration*.
2. **Supported account types:** "Accounts in any organizational directory and personal Microsoft accounts" (multi-tenant + personal). The app uses the `common` endpoint.
3. **Redirect URI (Web, exact):** `https://<your-app-domain>/api/v1/auth/oauth/microsoft/callback` (plus the `localhost:3300` variant for local testing).
4. *Certificates & secrets → New client secret.* Copy the value now; it is shown only once. Note its expiry date and set a reminder to rotate it.
5. *API permissions:* Microsoft Graph delegated `openid`, `email`, `profile` (the defaults). Sign-in asks only for these; the mail permissions for mailboxes are added in step 8.
6. Put the values in the server `.env`:
   ```
   MS_OAUTH_CLIENT_ID=<Application (client) ID>
   MS_OAUTH_CLIENT_SECRET=<secret value>
   ```
7. Recommended before launch: *Branding & properties → Publisher verification* (needs a Microsoft Partner Network ID). Until then, users see "unverified" on the consent screen.
8. **Microsoft 365 mailboxes (MBX-01, P3.1b, ADR-0054).** The same app is used; the api and the worker both read `MS_OAUTH_CLIENT_ID` and `MS_OAUTH_CLIENT_SECRET` (the worker refreshes tokens).
   - *API permissions:* add Microsoft Graph delegated `Mail.Send`, `Mail.Read`, `User.Read`, `offline_access` (least privilege; no `Mail.ReadWrite`).
   - *Redirect URI (Web, exact):* add `{APP_ORIGIN}/api/v1/mailboxes/oauth/microsoft/callback`.
   - Run `GRAPH_CHECK_TOKEN=<short-lived access token for a test mailbox> pnpm provider:check microsoft_graph`. It makes read-only calls and prints pass/fail only.
   - When it passes, engineering sets `realAdapter: true` for `microsoft_graph`. A first real connect on staging then checks the token exchange and refresh.

## Microsoft Entra publisher verification

Multi-tenant apps from an unverified publisher are blocked from user consent in many Microsoft
365 tenants. Admins then have to approve the app first. That blocks Microsoft sign-in today and
Graph mailboxes in Phase 3.
1. Join the Microsoft AI Cloud Partner Program (free) with a business email on your own domain,
   not a free mailbox. The partner account itself has to be verified, which is where most of the
   lead time goes.
2. In Entra: *App registrations → your app → Branding & properties*. Set the publisher domain to
   your product domain; this needs DNS access (item 7).
3. Enter the Partner ID under **Publisher verification** and save. The consent screen then shows
   a blue "verified" badge.
4. For MBX-01 (Graph mailboxes, built in P3.1b), add the delegated mail permissions and the
   mailbox callback URI as in [Microsoft sign-in](#microsoft-sign-in-auth-03) step 8
   (least privilege, ADR-0053/0054; INTEGRATIONS.md, Microsoft Graph). Sign-in keeps asking
   only for `openid email profile`.

## Google brand verification and Gmail OAuth app in testing mode

**Brand verification (item 2).** This is the sign-in consent screen in the same Google Cloud
project as item 1.
1. Verify ownership of the product domain in
   [Google Search Console](https://search.google.com/search-console) with a DNS TXT record
   (item 7).
2. *OAuth consent screen → Branding*. Fill in the app name, logo, the home page and privacy
   policy links on the product domain (item 8), the authorized domain, and a support email.
3. *Verification centre → Submit for verification*. Basic scopes (`openid email profile`) need
   only brand verification, not a security review. Google replies by email, usually within a
   few business days.

**Gmail OAuth app in testing mode (item 3, AD-20).**
1. Use a **separate** OAuth client and consent screen for mailboxes. Then sign-in never depends
   on the mailbox app's verification state.
2. Keep the publishing status at **Testing**. Add each design partner's Google account as a
   **test user** (up to 100) in the Google console, and the same addresses in
   `GMAIL_OAUTH_TEST_USERS` (comma-separated). The app offers Gmail sign-in only to those users
   and checks the connected address too; everyone else sees the app-password preset.
3. Scopes: `https://www.googleapis.com/auth/gmail.send` and
   `https://www.googleapis.com/auth/gmail.readonly` only. No `gmail.modify` and no `openid email`
   (ADR-0054; INTEGRATIONS.md, Gmail API).
4. **Credentials → OAuth client ID → Web application.** Authorized redirect URI (exact):
   `{APP_ORIGIN}/api/v1/mailboxes/oauth/google/callback`. Put the values in the server `.env`
   (read by the api and the worker, which refreshes tokens):
   ```
   GMAIL_OAUTH_CLIENT_ID=...
   GMAIL_OAUTH_CLIENT_SECRET=...
   GMAIL_OAUTH_TEST_USERS=partner1@example.com,partner2@example.com
   ```
5. Run `GMAIL_CHECK_TOKEN=<short-lived access token for a test mailbox> pnpm provider:check google_gmail`.
   It makes read-only calls and prints pass/fail only. When it passes, engineering sets
   `realAdapter: true` for `google_gmail`. A first real connect on staging then checks the token
   exchange and refresh.
6. Know the limits before inviting partners:
   - they see an "unverified app" warning;
   - refresh tokens of apps in Testing expire after 7 days, so partners reconnect weekly (the
     Gmail button says so);
   - everyone else uses SMTP/IMAP with an app password.
7. Restricted-scope verification and the paid CASA assessment (item 12) wait for V1.

## First data provider and email verifier

GATE-1 §5 recommends **Hunter.io** (its terms allow API use through a third-party product) and
**MillionVerifier** (verifier), with Bouncer as the fallback. Nothing is bought until you decide.
1. Record your decision in GATE-1 §5, or tell the engineer, so the Phase 2 adapter targets the
   right API.
2. Create the accounts. Confirm in the vendor dashboard:
   - the API is included in the plan;
   - the price per 1,000 lookups;
   - whether credits expire.

   Several prices in GATE-1 came from third-party sites.
3. Ask the vendor in writing anything the terms leave open: API use on behalf of our customers
   (BYOK), storage of returned data, use in AI prompts. Keep the answers with the contract.
4. Create a key for testing only. Customers bring their own keys in Phase 2, and keys never go
   in the repository.
5. In the OpenAI account, turn off training on API data, since provider fields will reach
   prompts.

**Status 2026-12-07:** Hunter is chosen and `pnpm provider:check hunter` passed with the owner's
key, so Hunter's real adapter is on: in real mode customers can connect their own Hunter key
(BYOK, 0 credits). MillionVerifier's live check is still to do.

## Our own Hunter key (ADR-0055)

Without a key of their own, workspaces use ours and pay in credits (1 per contact found). Until
this is done, the fallback works only in fake mode.
1. Ask Hunter in writing whether its terms allow our account to run searches on behalf of our
   customers and to store the results in their workspaces. Keep the answer with the contract.
   Do not continue without a yes.
2. Choose a Hunter plan whose price per search keeps 1 credit per contact found inside the PRD
   §8.6 guardrails.
3. Put the key in the server `.env` only: `HUNTER_API_KEY=...`.
4. Check it without storing it anywhere else: `HUNTER_CHECK_KEY=... pnpm provider:check hunter`.
5. Tell the engineer, who approves our key for customers (`platformFallbackApproved` on Hunter)
   and runs the release. Hunter's real adapter is already on (2026-12-07), for customers' own keys
   only; without this approval our key is never used in real mode.

## Apollo as a second data provider (ADR-0056)

The Apollo adapter works in fake mode only until this is done. Customers will bring their own
Apollo key; we never use an Apollo key of ours for them.
1. Ask Apollo in writing whether its API terms (§3(g)(i)(1), "may not provide access to any API to
   a third party") allow customers to use their own Apollo API key inside our product, and store
   the results in their workspaces. Keep the answer with the contract. Do not continue without a yes.
2. Confirm which Apollo plans include API access (the docs and the pricing page disagree), so the
   Channels page can say what customers need.
3. Create an Apollo account with a work email (free plans with a personal address get 403s) and
   create an API key.
4. Check it without storing it anywhere else: `APOLLO_CHECK_KEY=... pnpm provider:check apollo`
   (uses a few Apollo credits; about a minute because the industry check is paced).
5. Tell the engineer, who switches on Apollo's real adapter (`realAdapter`) and runs the release.

## Domains and Cloudflare DNS

1. Register the **product domain** (the app, the API, the marketing pages) and a separate
   **links domain** (unsubscribe links only, `/u/`). This keeps outreach reputation away from
   the app domain. OPS_SETUP.md budgets about $2–4 a month for both.
2. Move both domains' DNS to Cloudflare (free plan):
   - proxy the app records;
   - turn on DNSSEC.
3. Add the records that other tasks ask for:
   - the Search Console TXT record (item 2);
   - the Entra publisher domain verification (item 5);
   - the VPS A/AAAA records (OPS_SETUP.md).
4. **Transactional email (item 9).** Pick Amazon SES (lowest cost) or Resend (simplest), as in
   INTEGRATIONS.md.
   - Publish its SPF include, DKIM records and a DMARC record. Start with `p=none` and a
     reporting address, then tighten.
   - For SES, request production access (a support case) early. Until it is granted, SES sends
     only to verified addresses.
   - Outreach never uses this domain or provider: customers send from their own mailboxes.

## Legal documents

ROADMAP plans six weeks from the start of Phase 1. Draft with counsel familiar with
GDPR/UK GDPR, CAN-SPAM and PECR.
- **Terms of Service:** include the subscription, trial, credits (expiry, no cash value) and
  cancellation terms from PRD §8.
- **Acceptable Use Policy:** no purchased lists, no personal (non-business) contacts, no
  deceptive content, no LinkedIn automation. The AI input checks (AIC-PRE-12) refer to it.
- **Privacy notice:** for the product's own users. Each workspace links its own notice in
  outreach (WS-06).
- **Data Processing Agreement:** we are the processor for workspace data. Note that data
  providers may make the customer an independent controller (Hunter's DPA does).
- **Sub-processor list:**
  - the hosting provider;
  - Backblaze B2;
  - the LLM providers (OpenAI, Anthropic);
  - Sentry and Grafana Cloud;
  - transactional email;
  - the data providers and verifiers chosen in item 6;
  - Stripe, later.

  Publish it, and keep it current.

Put the privacy and terms links on the product domain before submitting item 2.
