# ADR-0072: Quality bar for screens: WCAG 2.2 AA, JavaScript budget, support address

- **Status:** Accepted · **Date:** 2026-12-31
- **Implements:** PRD §9, §10, WS-08 (milestones); P6.2.
- **Amends:** 01-frontend §8, §12 and §13, ADR-0039 (axe rules, screens covered), ADR-0043 (milestones),
  ADR-0061 (contact addresses).
- **Owner decisions (2026-12-31):**
  1. The JavaScript budget is **260 KB for public and sign-in pages and 300 KB for app pages** (gzip),
     enforced in CI. LCP under 2.5 s stays.
  2. The support address is **one setting**. While it is empty, no contact link is shown.
  3. The celebration cards for the first launch and the first meeting are built now.

## Context
The budget of 200 KB per route was written before the framework was chosen. Next.js and React alone are
161 KB, and pages measured 258 to 408 KB without anything failing. axe ran on 27 pages, in the light
theme and with WCAG 2.1 rules only. Error screens linked to an address that does not exist.

## Decision

### 1. Every screen is checked, from one list
- `apps/web/e2e/screens.ts` lists every page plus the dialogs and tabs worth checking.
  `src/screens.test.ts` fails when a page is missing from it.
- The Playwright project `ux` opens each one at 360, 768 and 1280 px (the console from 1024 px) in both
  themes: axe with the WCAG 2.2 AA rules, no sideways scrolling, touch targets of 44 px at 360 px, text at
  200%, no console errors. It runs in a time zone far from the server's. CI keeps the pictures 14 days.
- `keyboard.spec.ts` plays the main journeys without a mouse. Every stop of the Tab key must be visible and
  must not be covered; dialogs keep the focus, and Escape gives it back.
- `src/theme-contrast.test.ts` computes the contrast of the colour tokens in both themes.

### 2. Shared rules
- Form controls use `--control` for their border (3:1), and focus is a full-strength ring.
- Text in a status colour uses the `--*-text` tokens.
- Controls are 44 px high below `sm` and wherever the main pointer is coarse. The `tap` utility enlarges
  only the area that reacts.
- Dialogs with a form fill a phone screen, with their buttons at the bottom.
- `OnlineButton` closes send, approve and launch while offline and says why.
- Progress announces each new step once, not every count.
- Dialogs and sheets give the focus back to the control that opened them, also when that was a menu item
  (`packages/ui/src/lib/return-focus.tsx`): Radix does it only for its own triggers.
- Dates go through `LocalTime` (`useLocalDates` inside a sentence), and country names through `lib/countries.ts`: the server and the browser
  must write the same text.

### 3. JavaScript budget
- `infra/scripts/bundle-budget.mjs` adds up the chunks each page asks for and fails CI above the budget.
  It needs no dependency.
- Screens live in files of their own instead of one file per area, and dialogs load when they are first
  opened (`lazyDialog`).
- `dynamic()` always gets a `loading` component or `ssr: false` (lint rule). Without one it has no boundary of
  its own, and loading it replaces the whole page with its skeleton.
- `@lga/contracts` is cut into small files behind the same `index.ts`: importing one schema must not bring
  a whole area with it. What several areas share has a file of its own (`plan-usage.ts`, `country-codes.ts`,
  `send-window.ts`, `mailbox-view.ts`).
- Public pages do not load the data layer; sign-in pages load it without tooltips and menus.
- What a page shows at first load is not moved behind `next/dynamic` to get below the budget; the script
  counts only what the page asks for at once. Dialogs, other tabs, later steps and parts for one role may be.

### 4. Support address
- `SUPPORT_EMAIL` on the web app (public, optional). Error panels, the contact page, privacy, security and
  terms use it. Without it they show no address.

### 5. Milestones
- `FIRST_CAMPAIGN_LAUNCHED` and `FIRST_MEETING_BOOKED`, derived from the records themselves as in ADR-0043;
  `user_milestones` only stores that a person has seen the card. The migration marks them as seen in
  workspaces that already launched or met, so nobody gets a late card.

## Consequences
- A new page needs a line in `screens.ts`, or the unit tests fail.
- The `ux` project adds minutes to CI.
- Rejected: Lighthouse CI and a bundle analyser (two dependencies for numbers the script and Playwright
  already give), and Safari and Firefox runs (ADR-0039).
- A real screen reader and real phones are still a person's job. `docs/reviews/UX-PASS.md` has the script.
