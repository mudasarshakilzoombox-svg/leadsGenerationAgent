# Kill switches, account standing and the one-click unsubscribe check

Super Admin controls from ADR-0062 (P3.5). Until Super Admin MFA (P6.1), they are set over SSH with
the worker CLI. The HTTP routes under `/api/v1/admin` are refused in staging and production.
Every change needs a reason and writes an `audit_logs` row under the Super Admin named in `--actor`.

Run the commands on the server from `/opt/lga`:

```bash
docker compose -p lga run --rm worker node dist/cli.js <command> [options]
```

In development, from `apps/worker` after `pnpm --filter "@lga/worker..." build`, run
`node dist/cli.js <command> [options]`.

## 1. Kill switches

| Scope | Stops | Needs |
|-------|-------|-------|
| `SENDING_GLOBAL` | every outreach send on the platform (SP-02) and the scheduler tick | — |
| `SENDING_WORKSPACE` | one workspace's sends | `--workspace` |
| `SENDING_MAILBOX` | one mailbox's sends | `--workspace`, `--target <mailbox id>` |
| `AI_GLOBAL` | every AI task | — |
| `AI_WORKSPACE` | one workspace's AI tasks | `--workspace` |
| `AI_TASK` | one AI task everywhere, such as `draft.generate` | `--target <task key>` |
| `PROVIDER` | every call to one provider (like an open circuit) | `--target <provider key>`, such as `hunter` |

```bash
# Stop all sending now
node dist/cli.js admin:kill-switch set --scope SENDING_GLOBAL \
  --reason "Mailbox provider abuse report, investigating" --actor admin@example.com

# Stop one workspace
node dist/cli.js admin:kill-switch set --scope SENDING_WORKSPACE --workspace <workspace id> \
  --reason "Complaint spike" --actor admin@example.com

# See what is on (add --all for cleared switches too)
node dist/cli.js admin:kill-switch list

# Lift one (the id comes from list)
node dist/cli.js admin:kill-switch clear --id <switch id> --actor admin@example.com
```

Effect timing: the send claim reads the table on every send, so a sending switch stops new sends
at once. An email already handed to the mailbox provider finishes. Held sends retry every 15 min
and go out after the switch is cleared. AI and provider switches take effect within 5 s (the
reader's cache). Setting the same switch twice changes nothing.

`OUTREACH_SENDING=off` in the env file is the other global switch. It needs a restart and leaves
no audit row, so use the CLI during an incident.

## 2. Account standing

```bash
node dist/cli.js admin:standing --workspace <workspace id> --standing RESTRICTED \
  --reason "Hard bounces above 5% this week" --actor admin@example.com
```

| Standing | Effect |
|----------|--------|
| `GOOD` | none |
| `WARNING` | a banner only. Set automatically by the daily `workspace-standing-flag` check (50+ sends in 7 days with hard bounces > 5% or unsubscribes > 1%) |
| `RESTRICTED` | no launch and no resume; each mailbox sends at most half its daily limit |
| `SUSPENDED` | active campaigns pause (`WORKSPACE_SUSPENDED`); no sending, no credit spend and no AI except reply classification. Unsubscribes, bounces and reply sync keep working |

The workspace Owner gets an email with the reason on every change. Campaigns paused by a suspension
resume by themselves within 5 minutes after the standing is lifted (`campaign-auto-pause-resume`).
The automatic flag never lowers a standing a person set in the last 7 days.

## 3. One-click unsubscribe check (before `OUTREACH_SENDING=on` in production)

Run this once on staging, with a public links domain (`LINKS_ORIGIN`) and real mailboxes, after
P3.5 is deployed.

1. Launch a one-lead campaign to a Gmail address you control, sent from a connected mailbox.
2. In Gmail on the web, open the email. Check that **Unsubscribe** shows next to the sender name,
   then click it and confirm.
3. Check in the app:
   - Settings → Compliance → Suppression list shows the address with reason **Unsubscribed**;
   - the campaign's Leads card shows the lead as **Unsubscribed**;
   - `audit_logs` has `contact.unsubscribed` with method `ONE_CLICK`.
4. Repeat with an Outlook.com address (the Unsubscribe link at the top of the message).
5. Open the footer link of another test email in a browser. The page must show only the company
   name and a button. Reload it: nothing changes until you press the button. Press it and check the
   suppression again (method `LINK`).
6. Look in the nginx and API logs for `/u/`: every line must show `/u/[token]`, never the token.

When all of the above passes, set `OUTREACH_SENDING=on` in `/opt/lga/env/production.env` and redeploy
(or restart the worker).
