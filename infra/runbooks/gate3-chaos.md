# Gate 3: sending-safety chaos run

Gate 3 (ROADMAP Phase 3 exit) needs evidence that killing the worker and losing Valkey mid-send
causes **no duplicate and no lost send** (ADR-0023, ADR-0060), and that answers are applied
exactly once while that happens: **no send after a reply, unsubscribe or out-of-office, hard bounces
suppressed** (ADR-0063). This runbook covers the automated fake-mode chaos run and the checks on
the real dogfood campaign.

## 1. Automated chaos run (fake mode, dev machine or CI runner)

What it does (`infra/scripts/gate3-chaos.mjs`):
1. Seeds a throw-away workspace named `Gate 3 chaos <id>`: 3 fake mailboxes (alternating reliable
   and unreliable Sent copies, 100 a day, 1 s spacing), an active 2-step campaign with an
   "always" window and 60 pending leads with approved drafts (120 sends).
2. Starts the built worker with `OUTREACH_SENDING=on` and `FAKE_MAILBOX_LATENCY_MS=400`: each fake
   submission takes 400 ms, half before and half after the message is kept in the fake Sent
   folder, so a kill can land before submission, inside it, or after it was accepted.
3. Kills the worker hard (`taskkill /F` or `SIGKILL`) a random 20–70 s after it is ready, 6 times
   (long enough for the minute tick to schedule sends, so kills land mid-send). With
   `--drop-queues`, every other kill also obliterates the `campaign-scheduler` and `email-send`
   queues, as if Valkey lost its data.
   After the kill of round 3 (half the rounds), `inject` writes answers to 30 % of the sent
   step-1 messages into the fake mailboxes' inboxes (`--inject-fraction`, 0 turns it off), in
   rotation: a reply, an out-of-office, an auto-reply, a hard DSN, a soft DSN and a mailto
   unsubscribe. The later kills then also land in the middle of `inbox.sync` runs.
4. Starts one worker and waits (up to 30 min) until the reconcilers have recovered everything:
   `email-send-stuck` after 10 min, `email-send-orphans` after 15 min, swept every 5 min; and until
   every injected answer is stored (inbox sync every ~3 min, `inbox-sync-lag` after 15 min).
5. Checks and then deletes the workspace (`--keep` keeps it).

Steps:
```bash
pnpm infra:up
pnpm dev:stop                              # the dev worker must not run (it is never killed)
pnpm --filter "@lga/worker..." build
node infra/scripts/gate3-chaos.mjs --drop-queues
```

Pass criteria (the script exits 0 only when all hold):
- `dbDuplicates = 0`: no (lead, step) with more than one message that is not `FAILED`.
- `deliveredDuplicates = 0`: no (lead, step) whose Message-IDs reached a Sent folder twice, which
  is what the prospect would see.
- `confirmedNotDelivered = 0`: no message recorded as `SENT` (confirmed) that never left.
- No message left `SENDING`; every lead `COMPLETED`, or `REPLIED`, `BOUNCED`, `UNSUBSCRIBED`,
  `STOPPED` or `PAUSED` (out-of-office) after an answer; without injected answers the campaign is
  `COMPLETED`.
- `inbound.total` ≥ the injected count and `inbound.duplicates = 0`: every answer stored once.
- `inbound.sentAfterStop = 0`: no send claimed after a reply, unsubscribe or out-of-office was
  stored for that lead.
- `inbound.hardSuppressed ≥ inbound.hardBounces`: every hard bounce suppressed the address.

Reported, not failing: `unconfirmed` (sent, delivery unconfirmed) and `unconfirmedNotDelivered`
(a kill before submission on a mailbox without reliable Sent copies: recorded as sent and not
repeated, owner decision 2026-12-09). Record these numbers in the Gate 3 review.

The chaos worker is a full worker: it also sends the due emails of other dev workspaces (through
the fake mailboxes). The script only runs with `INTEGRATIONS_MODE=fake` outside production. `--drop-queues` removes
every job in the two send queues of the local Valkey, including other dev workspaces' jobs;
PostgreSQL recovers them the same way.

## 2. Real dogfood campaign (staging or production, owner)

Before: `OUTREACH_SENDING=on` only after P3.5 is in (owner decision 2026-12-09). Then:
1. Run the dogfood campaign (≥ 500 emails over 3 mailboxes, SMTP/IMAP and Microsoft).
2. Mid-campaign, once: `docker compose restart worker`, then `docker compose kill -s SIGKILL
   worker && docker compose up -d worker` during a busy minute. Do **not** remove the Valkey
   volume; a Valkey restart (`docker compose restart valkey`) is enough to test the queue loss path.
3. After 30 minutes, run the read-only checks:
   ```bash
   docker exec -i <postgres container> sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ws=<workspace uuid>' \
     < infra/scripts/gate3-duplicates.sql
   ```
   Sections 1 to 4 must return no rows; section 7 must stay within each mailbox's cap.
4. Spot-check the Sent folder of each mailbox for repeated subjects to the same address.

## 3. Real inbox sync (staging, owner)

The fake run covers the fake SMTP/IMAP inbox only; the Graph and Gmail fakes are fixtures. On
staging, with one mailbox of each kind (SMTP/IMAP, Microsoft 365 or Outlook.com, Gmail for an
allow-listed user) in a running campaign:
1. From another account, reply to one outreach email; within about 5 minutes the lead is
   `Replied` and its next step never goes out.
2. Turn on an out-of-office reply in a test recipient's mailbox and send it a step; the lead shows
   "Out of office until …" and resumes after that date.
3. Send to a non-existent address at a real domain; the DSN marks the lead `Bounced` and the
   address appears in Settings → Compliance → Suppression.
4. Reply to an outreach email with the subject `unsubscribe`; the contact is suppressed.
5. Channels shows "synced … ago" on every mailbox and no sync error. `inbox_sync_lag` must not
   appear in the logs for a healthy mailbox.
