# ADR-0061: Public website, plan catalog in contracts, and the `/app` entry

- **Status:** Accepted · **Date:** 2026-12-10
- **Implements:** the owner's request (2026-12-10) for a static public site (landing, pricing,
  about, contact and the policy pages) and an animated redesign of sign-in and sign-up.
- **Amends:** 10-billing §2 (the catalog file moves), 01-frontend (a public route group), ADR-0033
  (catalog location only), AGENTS.md (plan catalog path).
- **Owner decisions (2026-12-10):**
  1. **Pricing shows the PRD §8 prices**, read from the same catalog billing uses.
  2. **The contact form opens an email draft.** It validates in the browser, then opens the
     visitor's email app with a `mailto:` link. No backend, nothing stored. The addresses are
     placeholders (`hello@example.com` and similar) in one file until the owner sets real ones.
  3. **`/` is the landing page for everyone.** Signed-in visitors see "Open app" in the header.

## Context

The web app had no public pages: `/` redirected to `/login` or the workspace, and the sign-up form
asked people to accept terms that had no page. Pricing must not hard-code limits or prices (AGENTS.md),
but the catalog lived in `packages/core`, which the web app may not import.

## Decision

1. **Plan catalog in `@lga/contracts`.** `packages/core/src/platform/billing/plans.ts` moved to
   `packages/contracts/src/plans.ts` unchanged. Core's `platform/billing/plans.ts` now re-exports
   it by name, so every backend import keeps working. Contracts is isomorphic and already depends on
   Zod, which `PlanLimitsSchema` needs. Changing a price or limit is still one edit in one file.
2. **A `(marketing)` route group** in `apps/web`: `/`, `/pricing`, `/about`, `/contact`,
   `/privacy`, `/terms` (with `#acceptable-use`) and `/security`. The pages are static content
   (no API calls besides the optional session lookup for the header). They are indexed only when
   `APP_ENV=production`; every other environment keeps `noindex`.
3. **`/app` is the app entry.** It sends signed-in users to `homePath(session)` and others to
   `/login`. Every flow that used to land on `/` after signing in (password login, OAuth sign-in and
   link, identity-link confirm, email-change confirm, the mailbox OAuth fallback) now lands on `/app`.
4. **Reserved workspace slugs.** `slugify` suffixes names that equal a web route's first segment
   (`RESERVED_WORKSPACE_SLUGS` in the identity domain, for example `pricing` → `pricing-workspace`),
   so a page can never shadow a workspace URL.
5. **Motion without dependencies.** CSS keyframes in `components/site/site.css` plus small hooks
   (`useReducedMotion`, `useInView`, `usePageVisible`). Every keyframe defines only its start, so an
   element at rest is in its finished state. Under `prefers-reduced-motion` all of it is turned off.
   The two timed demos (the landing hero and the auth showcase) have a pause control, stop off-screen
   and in background tabs. Card loops play only on hover.
6. **CSP unchanged.** No external images, fonts or scripts; provider names are text, not logos.
   The `mailto:` link is opened with `window.location.assign`, which `form-action 'self'` allows.
7. **Honest content.** Demo UI uses invented people at `.example` domains; there are no
   testimonials, customer logos or results figures. The policy pages are plain-language summaries
   that say the full legal text comes before paid plans open.

## Consequences

- The pricing page, the sign-up copy and billing can never disagree on a price or a limit.
- Pages that link to `/` (the 404 page, the logo) now show the public site; signed-in users reach
  the app through "Open app" or `/app`.
- New public routes must be added to `RESERVED_WORKSPACE_SLUGS`.
- The legal summaries and the contact addresses need owner review before launch.
