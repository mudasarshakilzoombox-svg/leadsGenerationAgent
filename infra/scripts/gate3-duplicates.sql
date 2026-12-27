-- Gate 3 sending-safety checks for one workspace (ROADMAP Phase 3 exit, ADR-0023, ADR-0060).
-- Read-only: SELECTs only. Use it after the dogfood campaign and after a chaos run.
--
--   docker exec -i <postgres container> sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ws=<workspace uuid>' \
--     < infra/scripts/gate3-duplicates.sql
--
-- Every query is scoped to :'ws'. Output carries ids and counts only, never addresses or bodies.

\set ON_ERROR_STOP on
\echo '== 1. Duplicate sends: (recipient, step) with more than one message that is not FAILED (expect 0 rows) =='
SELECT m.recipient_id AS recipient_id, m.step_id, count(*) AS live_messages
FROM messages m
WHERE m.workspace_id = :'ws' AND m.direction = 'OUTBOUND' AND m.status <> 'FAILED'
  AND m.recipient_id IS NOT NULL
GROUP BY m.recipient_id, m.step_id
HAVING count(*) > 1;

\echo '== 2. Duplicate Message-IDs (expect 0 rows) =='
SELECT m.rfc_message_id, count(*) AS rows
FROM messages m
WHERE m.workspace_id = :'ws' AND m.direction = 'OUTBOUND' AND m.rfc_message_id IS NOT NULL
GROUP BY m.rfc_message_id
HAVING count(*) > 1;

\echo '== 3. Stuck sends: SENDING for more than 10 minutes (expect 0 rows once the reconciler ran) =='
SELECT m.id AS message_id, m.inbox_connection_id, m.error_code, m.updated_at
FROM messages m
WHERE m.workspace_id = :'ws' AND m.direction = 'OUTBOUND' AND m.status = 'SENDING'
  AND m.updated_at < now() - interval '10 minutes'
ORDER BY m.updated_at;

\echo '== 4. Orphaned slots: scheduled more than 15 minutes ago with nothing in flight (expect 0 rows) =='
SELECT r.id AS recipient_id, r.scheduled_send_at
FROM campaign_recipients r
WHERE r.workspace_id = :'ws' AND r.status = 'ACTIVE'
  AND r.scheduled_send_at < now() - interval '15 minutes'
  AND NOT EXISTS (
    SELECT 1 FROM messages m
    WHERE m.workspace_id = r.workspace_id AND m.recipient_id = r.id AND m.status = 'SENDING'
  );

\echo '== 5. Outcomes by status =='
SELECT m.status, m.delivery_unconfirmed, count(*) AS messages
FROM messages m
WHERE m.workspace_id = :'ws' AND m.direction = 'OUTBOUND'
GROUP BY m.status, m.delivery_unconfirmed
ORDER BY m.status, m.delivery_unconfirmed;

\echo '== 6. Leads by status, and the last block reasons of live leads =='
SELECT r.status, count(*) AS leads
FROM campaign_recipients r
WHERE r.workspace_id = :'ws'
GROUP BY r.status ORDER BY r.status;

SELECT r.last_block_reason, count(*) AS leads
FROM campaign_recipients r
WHERE r.workspace_id = :'ws' AND r.last_block_reason IS NOT NULL
GROUP BY r.last_block_reason ORDER BY count(*) DESC;

\echo '== 7. Sends per mailbox per UTC day against the effective cap (check no row exceeds it) =='
SELECT m.inbox_connection_id, date_trunc('day', m.created_at AT TIME ZONE 'UTC') AS utc_day,
       count(*) FILTER (WHERE m.status <> 'FAILED') AS sends, i.daily_limit
FROM messages m
JOIN inbox_connections i ON i.workspace_id = m.workspace_id AND i.id = m.inbox_connection_id
WHERE m.workspace_id = :'ws' AND m.direction = 'OUTBOUND'
GROUP BY m.inbox_connection_id, utc_day, i.daily_limit
ORDER BY utc_day, m.inbox_connection_id;
