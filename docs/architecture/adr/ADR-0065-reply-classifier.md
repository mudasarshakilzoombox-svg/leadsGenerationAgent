# ADR-0065: Reply classifier and automatic reply actions

- **Status:** Accepted · **Date:** 2026-12-29
- **Implements:** PRD INB-02 (AI classification) and INB-03 (automatic reply actions); P4.1.
- **Amends:**
  - ADR-0063: body phrases such as "remove me", left to the classifier there, are now honoured.
  - DATABASE_DESIGN §5.5: `tasks` with typed keys instead of `entity_type` / `entity_id`;
    `reply_classifications.actions`; lead stage `NOT_INTERESTED`.
  - 05 §11, 06 (jobs and reconcilers), 11 §2 (`POSITIVE_REPLY` key), 15 §6 (AIC-ACT-CLS).
- **Owner decisions (2026-12-29):**
  1. "Not interested" is a **new lead stage** that **blocks enrolling the contact again** for that
     ICP until someone reverses it.
  2. A reply that needs an answer creates an **inbox task and one email per conversation** to the
     mailbox owner, with a link and no reply text.
  3. A real OpenAI eval on made-up replies was approved (at most 3 full runs; 2 were used).

## Context
Since P3.6 inbox sync stores replies, stops sequences, pauses out-of-office leads and handles
bounces and "unsubscribe" subjects, all without AI. Nothing said what a reply *means*: an opt-out
written in the body was not honoured, and nobody was told that someone was interested.

A reply is text from a stranger. It may be written to steer the model, so the model can only label
it; code decides what happens.

## Decision

### 1. The `reply.classify` task
- Fast tier, free, 20 s, 4,000 / 300 tokens. It never waits for credits and runs in SUSPENDED
  workspaces.
- Input: the person's own words (`ownWords`), the subject, the sender's domain, and our previous
  email with links removed. Never the full address, other threads or contact fields.
- Output: category, confidence, sentiment, a one-line summary, a referral and up to 3 questions. A
  referral name or address is kept only when it is written in the reply. Return dates are always
  parsed by our code.

### 2. `ReplyClassifier` (module `inbox`)
- Inbox sync enqueues `reply.classify` (`inbox` queue, job id `cls_{messageId}`, 3 attempts) after
  each stored message.
- What sync already decided (out-of-office, bounce, `unsubscribe` subject) gets a classification by
  rule, without AI.
- **The opt-out rule comes first and needs no AI.** "unsubscribe", "remove me" or "stop emailing" in
  the person's own words suppresses at once, also when every provider is down. Quoted history and
  lines copied from our own email are removed first, so our footer never triggers it. Such replies
  have no AI summary.
- The model runs outside any transaction. One transaction then stores the classification (unique per
  message) and applies the effects, so a replay does nothing.
- After the last failed attempt the reply is stored as "Other" for a person to check.

### 3. The action gate (`decideReplyActions`)

| Category | Effect | Confidence |
|---|---|---|
| Unsubscribe | Suppress, stop every live lead | ≥ 0.6, or the rule |
| Out of office | Pause live leads until the clamped return date | ≥ 0.8 |
| Not interested | Lead → `NOT_INTERESTED` | ≥ 0.8 |
| Interested, Meeting request | Task and email; lead → `INTERESTED` and `POSITIVE_REPLY` | any; stage and event ≥ 0.7 |
| Question | Task and email | any |
| Referral, Wrong person | Task; no contact is created | any |
| Not now, Auto-reply, Other | Label only | n/a |
| Bounce | Nothing: only delivery reports count | never |

- Below 0.7 the reply also gets a `REVIEW_CLASSIFICATION` task ("Needs review").
- With suspected prompt injection only an unsubscribe applies; everything else is a review.
- An opt-out from a sender we cannot match to a contact becomes a review task.
- Nothing here sends, creates a contact or restarts a stopped lead. A reply never changes the stages
  Meeting booked, Won, Lost or Disqualified.
- Each write stays in its owning module: `UnsubscribeService`, `CampaignsInbound`,
  `LeadStageWriter` (scoring) and `ReplyEvents` (email-engine).

### 4. Tasks and emails
- `tasks` has two types, `RESPOND_TO_REPLY` and `REVIEW_CLASSIFICATION`, and composite foreign keys
  to the conversation and the message. One OPEN task per type and conversation (partial unique).
- It holds no title, so it stores no personal data. The other types of the original design, a
  priority and a due date wait for the feature that needs them.
- `notify_requested_at` marks a pending email and `notified_at` a sent one. The email
  `reply.needs_response` goes to the mailbox owner, else to the workspace Owner.

### 5. People correct the classifier
- `PATCH .../conversations/:id/messages/:messageId/classification` (`classifications.override`).
  The same category confirms it and closes the review.
- A change takes back the lead stage, the positive reply and the open tasks, then applies the new
  category without an email. **An unsubscribe and a stopped or paused sequence are never taken
  back.** A manual unsubscribe has the method `MANUAL`.
- `reply_classifications.actions` stores what was done, by whom and what was taken back. It feeds
  the timeline in the thread. The change is audited (`reply_classification.overridden`).
- `PATCH .../tasks/:id` (`inbox.reply`) marks a task done or dismissed.

### 6. Blocking a new enrollment
The skip reason `NOT_INTERESTED` looks at the contact's leads in **every version of the ICP**,
because a new version creates a fresh lead. It covers manual enrollment, Quick start and lead
refill. **Requalify** on the contact, or a category change, reverses it.

### 7. Reconcilers
- `reply-classification-missing`: inbound messages of the last 7 days without a classification after
  10 minutes; one extra try per hour.
- `reply-task-notify`: emails requested more than 2 minutes ago and not sent.

### 8. Evaluation
- 211 made-up replies in 12 categories and five languages, with ambiguous, quoted and hostile cases.
  The labels were fixed before any model saw them.
- The harness reports recall and precision per category. A real run fails below 90% overall or 98%
  `UNSUBSCRIBE` recall. A provider that does not answer is tried up to 3 times, as the job does; a
  wrong answer is never retried.

| Run (`gpt-6-luna`, prompt v1) | Correct | UNSUBSCRIBE recall | Notes |
|---|---|---|---|
| 1 | 206 / 211 (97.6%) | 86.8% (**failed**) | All 5 misses were connection timeouts, before the harness retried them |
| 2 | 209 / 211 (99.1%) | 100% | No retries needed; $0.025 |

The prompt did not change between the runs. INTERESTED recall was 95.5% in both.

## Consequences
- An opt-out in any wording is honoured, and the plain ones without AI.
- The two runs measure made-up replies. Real accuracy shows in the override rate (11 §6).
- `tasks` rows block nothing: an unanswered reply only stays in "Needs reply".
- Suggested replies, the composer, assignment and snooze are P4.2; the bell and the digest P4.3.
