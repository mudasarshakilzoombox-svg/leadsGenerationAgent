# UX, accessibility and responsive pass (P6.2)

- **Checked:** 2026-12-31, branch `feat/ux-pass`, built app in fake mode with the seeded sample data.
- **Criteria:** PRD §9 (states), §10 (responsive), WCAG 2.2 AA, the JavaScript budget of ADR-0072.
- **Verdict:** every automatic check passes on every screen. **Two things are not done: nobody has used the app with a real screen reader (§6), and nobody has tried it on a real phone.** The gaps against PRD §9 that remain are in §5.

## 1. What was checked, and how

| Check | How | Result |
|---|---|---|
| Every screen is covered | `e2e/screens.ts` lists all pages plus the main tabs and dialogs; `src/screens.test.ts` compares it with the page files | 62 pages, 81 checks |
| WCAG 2.2 AA rules | axe, light theme at 360, 768 and 1280 px; contrast again in the dark theme. The admin console at 1024 and 1280 px (desktop only, PRD §10.2) | No serious or critical issue |
| Sideways scrolling | Page width at each size | None |
| Touch targets | At 360 px each control reacts on at least 44 × 44 px; links inside a sentence are exempt | All |
| Large text | Browser font size at 200%: no lost words, no sideways scrolling | All |
| Browser errors | Console errors, also when the reader's time zone differs from the server's | None |
| Colour contrast | `src/theme-contrast.test.ts` computes each token pair in both themes: text 4.5:1, control borders and focus ring 3:1 | Pass |
| Keyboard only | `e2e/keyboard.spec.ts`, §3 | 6 of 6 journeys pass |
| JavaScript size | `infra/scripts/bundle-budget.mjs`, enforced in CI, §4 | All pages within budget |
| By eye | Pictures of the main screens at 360, 768, 1280 px and at 200% text | Found six problems the tools missed (§2) |

axe finds only some accessibility problems. A pass here is not proof of WCAG conformance.

## 2. Main problems found and fixed

| Problem | Who it affected | Fix |
|---|---|---|
| Closing most dialogs dropped the focus at the top of the page | Keyboard and screen-reader users | Dialogs and sheets give it back to the control that opened them, also from a menu |
| Field borders 1.27:1 (light) and 1.49:1 (dark), focus ring 1.64:1 | Low vision | Own border colour for controls and a full-strength ring, all at least 3:1 |
| A focused field could sit behind the sticky save bar; tab panels took the focus without showing it | Keyboard users | Scroll distance above the bar; a visible ring |
| Dates came from the server in UTC and changed in the browser with an error | Everyone outside UTC | One date component for the reader's own time zone |
| Send, approve and launch stayed active while offline | Everyone | Disabled, with the reason |
| Team page on a phone cut names to one letter; invitations and mailboxes were squeezed | Phone users | The controls go below the name |
| Small touch targets (chips, links, icon buttons), grids wider than the screen on the home page | Phone users | 44 px, and one column on phones |
| Text sized in pixels did not grow with the browser's font size | Low vision | Sizes in rem |
| The "replies may be late" notice appeared late and pushed the inbox down | Everyone, most on slow connections | Loaded with the page |
| Error screens linked to an address that does not exist | Everyone | One `SUPPORT_EMAIL` setting; no link while it is empty |
| "You have no access" did not say whom to ask | Members | Names the Owner and Admins |

New: celebration cards for the first launch and the first meeting, once per person.

## 3. Keyboard only

No clicks: every control is reached with Tab. Each stop must be visible and not covered, dialogs must keep the focus, and Escape must give it back.

| Journey | Result |
|---|---|
| Sign in | Pass |
| Sign up, website to active ICP | Pass |
| Campaign wizard, all steps | Pass |
| Draft review, approval, launch | Pass |
| Read a reply, change its category, write the answer | Pass |
| Log a meeting and cancel it | Pass |

## 4. Size and speed

**JavaScript per page (KB, gzip).** Next.js and React alone are 161 KB. Limits: 260 KB for public and sign-in pages, 300 KB for app pages (owner decision 2026-12-31).

| Page | Before | Now |
|---|---|---|
| Home | 271 | 195 |
| Pricing | 264 | 188 |
| Sign in | 288 | 233 |
| Dashboard | 320 | 282 |
| Inbox | 344 | 292 |
| Contacts | 408 | 299 |
| Contact | 408 | 298 |
| Find Leads | 408 | 295 |
| Discovery | 348 | 286 |
| ICP editor | 341 | 299 |
| Campaigns | 382 | 279 |
| Campaign | 382 | 292 |
| New campaign | 335 | 293 |
| Draft review | 325 | 295 |
| Onboarding | 356 | 293 |
| Channels | 343 | 292 |
| Settings | 344 | 299 |
| Compliance | 354 | 288 |
| Analytics | 326 | 278 |
| Billing | 311 | 280 |

Several app pages are within 5 KB of the limit. The next feature on one of them must load something on demand or split a file.

**Simulated mid-range phone, slow 4G (1.6 Mbps, 150 ms), median of 5 loads** (`node e2e/speed.mjs`):

| Page | Largest content shown (limit 2.5 s) | Reaction to a tap (limit 200 ms) |
|---|---|---|
| Dashboard | 1.50 s | 160 ms |
| Inbox | 1.33 s (3.44 s before the notice and font fixes) | 88 ms |

These come from a busy laptop, which the script corrects for by measuring the processor first. Treat them as an indication: staging is the real check.

## 5. PRD §9.2, screen by screen

Each row was compared with the code. The pictures come from the `ux` project: CI keeps all of them for 14 days as the file `ux-screens`. Samples: [phone](ux-pass/phone-360.jpg), [tablet, dark](ux-pass/tablet-768-dark.jpg), [desktop](ux-pass/desktop-1280.jpg). "Yes" means the state exists as the PRD describes it; **Gap** is explained under the table. Behaviour tests are the end-to-end files in `apps/web/e2e/`.

| Screen | Empty | Loading | Error | Success | In `screens.ts` | Behaviour tests |
|---|---|---|---|---|---|---|
| Sign up / Login | n/a | Yes | Yes | Yes | `signup`, `login`, `forgot-password`, `reset-password`, `login-link` | auth, keyboard |
| Verify email | Yes | Yes | Yes | Yes | `verify-email`, `email-confirm`, `email-revert` | auth |
| Dashboard | Yes | Yes | **Gap 1** | Yes | `dashboard` | dashboard |
| Website analysis | Yes | Yes | Yes | Yes | `business-profile-new`, `onboarding` | onboarding, keyboard |
| Business profile | Yes | Yes | Yes | Yes | `business-profile`, `business-profiles` | onboarding |
| ICP list / editor | Yes | Yes | Yes | Yes | `icp-list`, `icp-editor` | onboarding, keyboard |
| Data provider connect | Yes | Yes | Yes | Yes | `integrations` | integrations |
| Discovery run | Yes | Yes | Yes | Yes | `discover`, `discovery-run` | records |
| CSV import | Yes | Yes | Yes | Yes | `import`, `import-progress` | imports |
| Prospects / Leads tables | Yes | Yes | Yes | Yes | `contacts`, `contacts-no-results`, `companies`, `find-leads`, `lead-lists`, `lead-list` | records, scoring |
| Lead detail | Yes | Yes | Yes | Yes | `contact-detail`, `company` | records, enrichment |
| Mailboxes | Yes | Yes | Yes | Yes | `integrations` | mailboxes |
| Sending domain check | n/a | Yes | Yes | Yes | `integrations` | mailboxes |
| Campaign list | Yes | Yes | Yes | Yes | `campaigns` | campaigns |
| Campaign wizard | Yes | Yes | Yes | Yes | `campaign-new`, `campaign-new-steps`, `campaign-edit` | campaigns, keyboard |
| Draft review queue | Yes | Yes | Yes | Yes | `campaign-review` | drafts, keyboard |
| Launch / approval | n/a | Yes | Yes | Yes | `campaign-approvals`, `campaign` | launch-approval, keyboard |
| Campaign report | **Gap 2** | Yes | Yes | Yes | `campaign-report` | analytics |
| Inbox | Yes | Yes | Yes | **Gap 3** | `inbox`, `inbox-thread` | replies, keyboard |
| Suggested reply | n/a | Yes | Yes | Yes | `inbox-thread` | replies |
| Meetings | Yes | Yes | Yes | Yes | `meetings`, `meeting-log` | meetings, keyboard |
| Analytics | Yes | Yes | **Gap 1** | Yes | `analytics`, `analytics-deliverability`, `analytics-usage` | analytics |
| Billing / Usage | n/a | Yes | Yes | Yes | `billing`, `billing-return` | billing, limits |
| Members | Yes | Yes | Yes | Yes | `settings-team`, `invitation` | auth, limits |
| Suppression list | Yes | Yes | Yes | Yes | `compliance` | compliance |
| Super Admin console | n/a | Yes | Yes | **Gap 4** | `admin-*` | admin |

**Gaps against §9.2** (each needs an API change, so not part of this pass)
1. Dashboard and Analytics load all figures in one request, so an error shows one panel for the page, not one per widget.
2. A campaign report without sends does not give the time of the first send.
3. A thread is not moved to "Done" by sending a reply; the person marks it.
4. Console actions confirm without an audit reference; the platform log shows the entry.

**Smaller differences from §9.1 and §10, accepted for now**
- Archiving a campaign has no undo. Confirmations that ask for a reason put the focus in the reason field, not on Cancel.
- Quoted text in a thread is not folded. Loading placeholders are general shapes, not copies of each page.
- On phones the draft's Approve button is not fixed to the bottom, and draft review, audit log and suppression list show their filters in the page instead of behind "Filters (n)".
- On tablets Find Leads and Campaigns have no column menu.
- Error messages in toasts give a reference only for server faults (5xx).

## 6. Screen reader: not done, 10 minutes

Needs a person with Windows, Chrome and the free [NVDA](https://www.nvaccess.org/download/). Insert is the NVDA key.

| # | Do | Should hear | Result |
|---|---|---|---|
| 1 | Open the sign-in page, press Tab | Skip link, then each field with its label | |
| 2 | Send a wrong password | The error is read without searching for it | |
| 3 | Sign in, press H several times | Page title first, then section headings in order | |
| 4 | Press D | Navigation and main are named | |
| 5 | Contacts: press T, then Ctrl+Alt+arrows | Table name, then the column header with each cell | |
| 6 | Open Add contact, then Escape | The dialog's title; afterwards the "Add contact" button | |
| 7 | Verify an email | The result is announced once, not repeated | |
| 8 | Draft review: press A on a draft | That it was approved, then the next draft | |
| 9 | Inbox: open a thread | Sender, category and "suggested by AI" | |
| 10 | Turn off the network | That you are offline, and that Send is unavailable | |

- **Run by / date:** open
- **Problems found:** open
