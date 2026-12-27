# ADR-0043: Guided onboarding, milestones and checklist dismissal (P1.4)

- **Status:** Accepted · **Date:** 2026-11-30 · **Implements:** PRD WS-08 (AC1 deep links, AC2 dismissal), PRD §9 "Success: milestone", 01-frontend §159 (`Milestone`, tracked server-side), ROADMAP Phase 1 "Onboarding"

## Context
After P1.1 to P1.3 every step from a website to an active ICP had a real flow, but a new user
had to find them alone:
- the WS-08 checklist linked to separate pages;
- nothing celebrated the first active ICP;
- the Owner could not dismiss the checklist (WS-08 AC2).

## Decision
1. **The guided setup's step is derived, never stored.**
   - `GET /workspaces/:id/onboarding?profile=` computes it from the business profile, its
     latest website analysis and its ICPs, via the pure `onboardingStep`
     (`modules/onboarding/domain`).
   - The steps are `verify_email`, `website`, `analysis`, `review`, `icps` and `done`.
   - Leaving and coming back resumes at the right step, and there is no state to drift.
   - The business is `?profile=` when given (another workspace's id gets a 404). Otherwise it is
     the newest non-archived business.
   - The website step is prefilled from the workspace name and the website given at signup
     (`workspaces.settings.websiteUrl`).
2. **One web route, `/[workspace]/onboarding`,** with four visible steps: website, review the
   business, review ICPs, activate.
   - It reuses the existing flows. `CreateProfileForm` and `ProfileAnalysisPanel` are extracted
     from the profile pages; `GenerateIcpsDialog` and the activate route come from P1.3.
   - Choosing an ICP is client state only; activation is the existing If-Match
     `POST /icps/:id/activate`.
   - New workspaces open the setup. So do the checklist (`analyze_website` and `activate_icp`
     deep-link to it until they are done), the next-step banner, the empty project switcher and
     the empty states of Project docs and Businesses.
3. **Milestones are "shown once" per member** (new module `onboarding`, table
   `user_milestones`).
   - Achievement is derived: `FIRST_ICP_ACTIVATED` is `min(icps.activated_at)`.
   - Only the fact that a member has seen it is stored, one row per (workspace, user, key). The
     rows go with the workspace or the user.
   - A milestone is pending for a member when it is reached, was reached after they joined, and
     they have not seen it. People who join later never get a stale celebration.
   - The card POSTs `milestones/:key/seen` when it appears (idempotent, `@SelfService`). It
     shows on the setup's last step and on the dashboard, with the next suggested step (Find
     leads).
4. **Checklist dismissal (WS-08 AC2)** is the Owner-only permission `onboarding.dismiss`.
   - It is stored as `workspaces.settings.onboardingDismissedAt`, written by the workspaces
     module (`WorkspaceSettingsService.setOnboardingDismissed`), which owns the row.
   - It is one atomic JSONB update that also moves the row version, so a concurrent settings
     PATCH gets 412 instead of losing it.
   - It is audited as `workspace.onboarding_dismissed` / `_restored`, with ids only. There is
     an Undo, and `POST onboarding/restore` shows the checklist again.

## Consequences
- One expand-only migration (`milestone_key` enum, `user_milestones`). The workspace purge
  picks the table up from the FK graph.
- `insights` reads pending milestones through the `onboarding` module's `index.ts` (no cycle).
- Later milestones (first campaign launched, first meeting) add an enum value and a derived
  achievement time. No new table.
- The long-lead external tasks for Phase 1 are tracked in `docs/LONG_LEAD_TASKS.md` with owner,
  lead time, start-by and status.
- **Fixes found while testing the flow end to end** (shared code, so they help every page):
  - The profile view keeps polling while the profile says `ANALYZING`. The profile and its
    latest run are read separately, so a fast run could finish between the two reads, and the
    page then stopped polling (`profilePoll`).
  - The sticky save bars on the profile and ICP editors sit above the phone bottom navigation.
    "Looks right" was hidden behind it at 360 px.
  - Loading skeletons have `role="status"` (axe: `aria-label` needs a role).
  - The "Trial" badge uses `text-brand-text`, and the logo link's name includes "Trial" (axe:
    contrast and label-in-name).
  - Sonner's success-toast text is darker, to reach 4.5:1.
- The user_milestones FK to users is a follow-up migration, because composite keys must point at
  `(workspace_id, id)` (ADR-0033).
