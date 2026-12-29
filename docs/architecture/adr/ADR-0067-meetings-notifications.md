# ADR-0067: Meetings logged by hand and notifications

- **Status:** Accepted · **Date:** 2026-12-29
- **Implements:** PRD MTG-02 (log a meeting), the rest of MTG-01 (`{{bookingLink}}`), NOT-01 (bell)
  and NOT-02 (email preferences and digest); P4.3.
- **Amends:**
  - DATABASE_DESIGN: §5.6 (`meetings`), `notifications` (no stored title, body or link) and
    `workspace_members.digest_sent_on`.
  - 06 §10: the digest is selected every 15 minutes, not every hour.
  - ADR-0065: the reply email now goes through `Notifier`.
- **Owner decisions (2026-12-29):**
  1. A meeting stops **every live sequence of the contact**. Only the chosen lead becomes "Meeting
     booked".
  2. The digest shows **names and category**, never reply text.
  3. The instant reply email and the digest are **both on** by default; each can be turned off.
  4. `{{bookingLink}}` falls back to the personal and workspace link **in templates only**. AI
     campaign emails keep using only the campaign's own link.

## Context
People could answer a reply, but not record the meeting that followed, so someone who agreed to meet
could still be in a running sequence. Launch requests, paused campaigns and finished jobs were only
visible by email or by looking for them.

## Decision

### 1. Meetings
- A new `meetings` module owns the table. Everything a meeting changes happens in one transaction:
  1. lock and stop the contact's live enrollments (`CampaignsInbound.onMeetingBooked`), with the
     same row locks as the send claim and the reply handler;
  2. create the meeting, with the lead's earlier stage in `previous_lead_stage`;
  3. move the lead to `MEETING_BOOKED` (`LeadStageWriter`);
  4. write one `MEETING_BOOKED` message event, which reports count;
  5. close the open "respond" task of the conversation.
- The client sends a wall-clock date and time with an IANA time zone; the server converts it. A time
  that daylight saving skips is a field error. A time that occurs twice (one hour a year)
  is accepted as one of the two. Past meetings are allowed.
- An email already handed to the mailbox cannot be recalled. The dialog says so.
- **Cancel** removes the event and gives the stage back, unless another meeting is on or a person
  changed the stage since. It never restarts a sequence.
- A new time sets `RESCHEDULED`. Edit and cancel need `If-Match`; create needs an
  `Idempotency-Key`. `meetings.manage` (Owner, Admin, Member) guards all three, and all are audited
  without names or notes.
- We send no invitation and touch no calendar.

### 2. Notifications
- `NOTIFICATION_CATALOG` (`@lga/contracts`) lists every type and its email rule: `always` (critical:
  launch requests, paused campaigns, mailbox problems, sending standing), `optional` (on until
  turned off) or `none` (bell only).
- `Notifier.notify` is the only entry point. It writes one row per person, then queues the email if
  that person wants it. `dedupe_key` is unique per person, so a repeated event changes nothing. The
  `notification-email-pending` reconciler sends emails that never reached the queue.
- Account emails (verification, reset, invitations) stay outside: they are not notifications.
- **Rows hold ids and codes only**, no title, body or link. The text is built when it is read, with
  access checked again. A name is therefore never kept here, and an erasure has nothing to clean. If
  the subject is gone, the text is neutral and has no link.
- There is no foreign key to the subject: ids are enough, and the table stays out of the graph that
  the batched workspace purge plans from (ADR-0038, ADR-0066).
- Every route works for the signed-in member only. Another member's notification is a 404.
- Removing a member deletes their notifications there. Rows are deleted after 90 days.
- Credit warnings show in the bell once per credit period. Their emails, and the trial and payment
  alerts, come with billing (Phase 5, ADR-0046). The bell shows nothing for them until then.

### 3. Daily digest
- `notify.digest-dispatch` runs every 15 minutes, so zones with a 30 or 45 minute offset are on time
  too. It selects members whose local time is between 07:00 and 12:00 and who had no digest today.
  After noon the day is skipped: an outage never sends an old digest at night.
- Time zone: the person's, else the workspace's.
- `notify.digest` claims `digest_sent_on` before it sends, so there are never two on one day. A crash
  between claim and send loses that day's digest, which is the better failure.
- Content: open "respond" tasks assigned to the person or to nobody, at most 10, then "and N more".
  Nothing open means no email. Read-only members get none.
- The job holds ids. Names are read when it is sent and appear in the email only.

### 4. `{{bookingLink}}`
- The PRD wrote `{{booking_link}}`; the other fields are camelCase, so it is `{{bookingLink}}`.
- Order in templates: the campaign's link, the personal link of the sending mailbox's owner, the
  workspace link. Exactly that URL is allowed by the lint.
- With no link and no fallback text the field stays visible and blocks approval, like the others.

## Consequences
- Every new event needs a catalog entry, and its text builder is type-checked against it.
- Reports count a meeting on the day it was logged, not on the day it takes place.
- The bell polls every 60 seconds; there is no push.

## Alternatives considered
- **Storing title and body:** simpler to read, but keeps names that an erasure must find.
- **Stopping only the chosen lead's sequence:** the person would still get outreach after agreeing
  to meet.
- **An hourly digest job:** half an hour late in India, 45 minutes late in Nepal.
