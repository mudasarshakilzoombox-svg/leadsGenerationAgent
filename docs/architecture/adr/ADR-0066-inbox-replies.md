# ADR-0066: Unified inbox, replies and suggested replies

- **Status:** Accepted · **Date:** 2026-12-29
- **Implements:** PRD INB-01 (inbox views), INB-04 (unified inbox), INB-05 (suggested replies) and
  MTG-01 (booking link, for suggested replies); P4.2.
- **Amends:**
  - ADR-0060: `OutboundSender` gets a second entry for replies, still the only send path.
  - 01 §10 and §11: remote images also need the page's own CSP to allow them.
  - DATABASE_DESIGN §5.5, 05 §6, 06 (job and reconcilers), 07 §6, 14 (TM-04), 15 §6.
- **Owner decisions (2026-12-29):**
  1. The booking link is built now: one per workspace (Owners, Admins) and a personal one per user,
     which is used first.
  2. Replies stay **off while `OUTREACH_SENDING` is off**. The composer says why. SP-02 has no
     exception for people.
  3. A real OpenAI eval on made-up conversations was approved (at most 3 full runs).

## Context
Since P4.1 replies are classified and create tasks, but nobody could answer them in the app.
A reply is a 1:1 email a person writes. It needs the same protection against double sends and
against emailing someone who opted out, but not the limits of cold outreach.

## Decision

### 1. One send path, two sources
- `OutboundSender.sendReply` shares claim, delivery, finish and stuck-send code with campaign
  emails. The inbox implements the `REPLY_SOURCE` port, next to `OUTBOUND_SOURCE`.
- `evaluateReplyPolicy` runs SP-01 (standing), SP-02 (kill switches and the global switch), SP-05
  (suppression) and the "mailbox connected" part of SP-10, and returns the same `AllowedSend`. No
  campaign allowance, cap, window, spacing or country policy applies.
- The email goes to the sender of the answered message, who may be a colleague of the contact. Both
  addresses are checked for suppression.
- No footer, no `List-Unsubscribe`. Signature and threading headers stay.
- A reply counts in the mailbox's daily total, so campaigns slow down, but the cap never blocks it.
- A reply writes no campaign `SENT` event, so campaign numbers do not change. A hard bounce still
  suppresses the address.

### 2. A reply is stored, then sent once
- `POST .../conversations/:id/replies` stores a `conversation_replies` row and commits. The job
  `email.reply` (queue `email-send`, ids only) sends it.
- The Idempotency-Key is unique per workspace in PostgreSQL. `messages.reply_id` with the partial
  unique `messages_reply_once_key` allows one live message per reply. A provider is tried once; a
  crash is resolved by `email-send-stuck` and never resent.
- One reply per conversation waits at a time.
- A failed or blocked reply keeps its text and a reason code; the person edits it and sends again.
- `reply-send-pending` enqueues lost jobs. After 24 hours the reply is marked "not sent" instead of
  going out late.

### 3. Suggested replies (`reply.suggest` v1)
- Standard tier, 1 credit, 6,000 / 600 tokens, 45 s. Input: the reply, up to 3 of our earlier
  messages, the business profile and brand voice, the booking link and the sender's first name.
- **Opening a thread asks once per reply**, only for Interested, Meeting request and Question, only
  for someone who may reply, only while it is unanswered, and not with suspected prompt injection.
  "Write another" is a click and costs another credit.
- Checks: at most 200 words, links only to our own site or the booking link, no unsupported claims,
  no placeholders, one repair. Otherwise the credit is released.
- The gate allows one effect: store the text. The composer inserts it into an **empty** box only.
- Out of credits, AI down or no usable text: the composer says so and stays open for writing by hand.
- `reply-suggestion-stuck` runs lost suggestions again and gives up after 15 minutes.

### 4. Inbox state
- "Needs attention" (default) = Interested, Meeting request, Question or Needs review, not done and
  not snoozed. Other views: All, Unread, Other (unmatched), Snoozed, Done; filters for category,
  mailbox, campaign, business profile and assignee.
- Snooze ends by comparing times in the query, without a job. New mail reopens a done or snoozed
  conversation. Sending a reply or "Mark done" closes the open "respond" task.
- Assigning moves the open tasks. Removing a member clears their assignments through the
  `MEMBER_REMOVAL_HOOK` port, because `workspaces` may not import `inbox`.

### 5. Booking link
- The workspace link lives in `workspaces.settings`, the personal one in
  `workspace_members.booking_url`. `https:` only; it is inserted and never fetched.
- `{{booking_link}}` in campaign templates comes with a later step.

### 6. Rendering email HTML
- `SafeEmailFrame` is the only renderer: `sandbox=""` and its own CSP. Plain text is the default on
  phones.
- A `srcdoc` frame also inherits the CSP of its page. The page policy therefore allows `https:`
  images only for a page load of `/<workspace>/inbox?images=<message>`, which is what "Show images"
  links to, after a warning. Everywhere else remote images stay blocked twice.

### 7. Erasure and access
`conversation_replies` and `reply_suggestions` are part of the access export, and an erasure clears
their texts and instructions in the same transaction as the messages.

## Evaluation
42 made-up conversations in five languages: with and without a booking link, questions the profile
cannot answer, and hostile text. Fixed rules judge length, links, claims, language and forbidden
text. Rules cannot judge tone; a person should read some outputs.

| Run (`gpt-6.2-sol`, prompt v1) | Passed | Cost |
|---|---|---|
| 1 | 42 / 42 | $0.084 |
| 2 | 42 / 42 | $0.086 |

The answers of run 2 were read once. They never invent a price, a date or a certificate and ignore
the hostile instructions. Spanish and Dutch answers mix formal and informal address between cases;
the prompt gives no rule for it yet.

## Consequences
- With sending switched off in real mode, nobody can answer from the app until the owner turns it on.
- A suggestion can cost a credit for a thread somebody only wanted to read. The three categories and
  the once-per-reply rule keep that small.
- Attachments, CC, new outbound threads and undo send are not part of this step. Meeting logging,
  the bell and the digest are P4.3.
