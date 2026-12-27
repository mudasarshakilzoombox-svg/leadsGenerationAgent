-- Gate 2 metrics for one workspace (docs/reviews/GATE-2.md §5). Read-only: SELECTs only.
--
--   docker exec -i <postgres container> sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ws=<workspace uuid>' \
--     < infra/scripts/gate2-metrics.sql
--
-- Every query is scoped to :'ws'. Output carries counts and ids only, never addresses or names.

\set ON_ERROR_STOP on
\echo '== 1. Verified, scored leads from the active ICP (criterion 1: >= 200) =='
SELECT i.id AS icp_id, i.name AS icp, i.version,
       count(l.id)                                                AS leads,
       count(l.id) FILTER (WHERE l.score IS NOT NULL)             AS scored,
       count(l.id) FILTER (WHERE l.score IS NOT NULL AND c.email_status = 'VALID') AS verified_and_scored,
       count(l.id) FILTER (WHERE l.score_requested_at IS NOT NULL) AS still_pending
FROM icps i
JOIN leads l ON l.workspace_id = i.workspace_id AND l.icp_id = i.id
JOIN contacts c ON c.workspace_id = l.workspace_id AND c.id = l.contact_id AND c.deleted_at IS NULL
WHERE i.workspace_id = :'ws' AND i.status = 'ACTIVE'
GROUP BY i.id, i.name, i.version;

SELECT l.tier, count(*) AS leads
FROM leads l JOIN icps i ON i.workspace_id = l.workspace_id AND i.id = l.icp_id AND i.status = 'ACTIVE'
WHERE l.workspace_id = :'ws'
GROUP BY l.tier ORDER BY l.tier NULLS LAST;

\echo '== 2. Suppressed or excluded contacts admitted (criterion 2: expect 0 rows) =='
\echo '-- 2a. Contacts created after a matching domain suppression existed (domain or a parent domain).'
SELECT c.id AS contact_id, s.reason, s.created_at AS suppressed_at, c.created_at AS admitted_at
FROM contacts c
LEFT JOIN companies co ON co.workspace_id = c.workspace_id AND co.id = c.company_id
JOIN suppressions s ON s.workspace_id = c.workspace_id AND s.domain IS NOT NULL
 AND s.created_at < c.created_at
 AND (   split_part(c.email_normalized, '@', 2) = s.domain
      OR split_part(c.email_normalized, '@', 2) LIKE '%.' || s.domain
      OR co.domain = s.domain OR co.domain LIKE '%.' || s.domain)
WHERE c.workspace_id = :'ws';

\echo '-- 2b. Contacts created after a matching address suppression existed (rows with a display address;'
\echo '--     hash-only rows need the pepper and are covered by the integration tests).'
SELECT c.id AS contact_id, s.reason, s.created_at AS suppressed_at, c.created_at AS admitted_at
FROM contacts c
JOIN suppressions s ON s.workspace_id = c.workspace_id AND s.email_normalized = c.email_normalized
 AND s.created_at < c.created_at
WHERE c.workspace_id = :'ws';

\echo '-- 2c. Contacts admitted into a company that was already EXCLUDED or DO_NOT_CONTACT.'
SELECT c.id AS contact_id, co.status, co.updated_at AS company_updated_at, c.created_at AS admitted_at
FROM contacts c
JOIN companies co ON co.workspace_id = c.workspace_id AND co.id = c.company_id
WHERE c.workspace_id = :'ws' AND co.status IN ('EXCLUDED', 'DO_NOT_CONTACT')
  AND co.updated_at < c.created_at;

\echo '-- 2d. Credits settled for a contact or company after it was suppressed or excluded (expect 0 rows).'
SELECT u.reference_type, u.action, count(*) AS settled_rows, sum(u.quantity) AS millicredits
FROM usage_ledger u
LEFT JOIN contacts c ON u.reference_type = 'contact' AND c.workspace_id = u.workspace_id AND c.id::text = u.reference_id
LEFT JOIN companies co ON co.workspace_id = u.workspace_id
 AND co.id::text = CASE WHEN u.reference_type = 'company' THEN u.reference_id ELSE c.company_id::text END
WHERE u.workspace_id = :'ws' AND u.metric = 'CREDITS' AND u.status = 'SETTLED'
  AND (   (c.status IS NOT NULL AND c.status <> 'ACTIVE' AND u.updated_at > c.updated_at)
       OR (co.status IN ('EXCLUDED', 'DO_NOT_CONTACT') AND u.updated_at > co.updated_at)
       OR EXISTS (SELECT 1 FROM suppressions s WHERE s.workspace_id = u.workspace_id
                    AND s.created_at < u.created_at AND s.reason <> 'INVALID_ADDRESS'
                    AND (   (s.email_normalized IS NOT NULL AND s.email_normalized = c.email_normalized)
                         OR (s.domain IS NOT NULL AND (co.domain = s.domain OR co.domain LIKE '%.' || s.domain)))))
GROUP BY u.reference_type, u.action;

\echo '== 3. Provenance (criterion 3: missing = 0) =='
SELECT f.field, count(*) FILTER (WHERE f.v IS NOT NULL) AS values_stored,
       count(*) FILTER (WHERE f.v IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM field_provenance fp
         WHERE fp.workspace_id = c.workspace_id AND fp.contact_id = c.id AND fp.field = f.field)) AS missing
FROM contacts c
CROSS JOIN LATERAL (VALUES ('email', c.email), ('firstName', c.first_name), ('lastName', c.last_name),
                           ('title', c.title), ('country', c.country), ('linkedinUrl', c.linkedin_url)) AS f(field, v)
WHERE c.workspace_id = :'ws' AND c.deleted_at IS NULL
GROUP BY f.field ORDER BY f.field;

\echo '== 4. Credit ledger (criterion 4) =='
\echo '-- 4a. Grants: remaining must be between 0 and granted.'
SELECT source, granted_millicredits, remaining_millicredits,
       (remaining_millicredits < 0 OR remaining_millicredits > granted_millicredits) AS violation
FROM credit_grants WHERE workspace_id = :'ws' ORDER BY expires_at;

\echo '-- 4b. Charges per action against PRD §8.4 (off_price = settled rows not a whole multiple of the unit).'
WITH prd(action, unit) AS (VALUES ('VERIFICATION', 1000), ('AI_DRAFT', 1000), ('AI_REPLY', 1000),
  ('RESEARCH', 2000), ('WEBSITE_ANALYSIS', 20000), ('ICP_GENERATION', 5000), ('SCORE_ADJUST', 200),
  ('DISCOVERY_CONTACT', 1000), ('EMAIL_FINDER', 1000), ('COMPANY_ENRICHMENT', 1000))
SELECT u.action, u.status, count(*) AS rows, sum(u.quantity) AS millicredits,
       count(*) FILTER (WHERE u.status = 'SETTLED' AND u.quantity % p.unit <> 0) AS off_price,
       count(*) FILTER (WHERE u.shortfall_millicredits > 0) AS with_shortfall
FROM usage_ledger u LEFT JOIN prd p ON p.action = u.action
WHERE u.workspace_id = :'ws' AND u.metric = 'CREDITS'
GROUP BY u.action, u.status ORDER BY u.action, u.status;

\echo '-- 4c. Settled total equals what the grants paid.'
SELECT (SELECT coalesce(sum(quantity - shortfall_millicredits), 0) FROM usage_ledger
         WHERE workspace_id = :'ws' AND metric = 'CREDITS' AND status = 'SETTLED') AS settled_paid,
       (SELECT coalesce(sum(granted_millicredits - remaining_millicredits), 0) FROM credit_grants
         WHERE workspace_id = :'ws') AS debited;

\echo '-- 4d. Reservations still held for more than 30 minutes (expect 0).'
SELECT count(*) AS stale_reservations FROM usage_ledger
WHERE workspace_id = :'ws' AND metric = 'CREDITS' AND status = 'RESERVED' AND created_at < now() - interval '30 minutes';
