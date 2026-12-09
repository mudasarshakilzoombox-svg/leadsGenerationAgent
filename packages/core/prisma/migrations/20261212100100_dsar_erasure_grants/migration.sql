-- CMP-04 erasure (ADR-0059): the event logs stay append-only, but an erasure must detach them
-- from the person. The app role gets UPDATE on the link and payload columns only; the facts
-- (type, campaign, step, mailbox, occurred_at, dedupe key, hash, method) stay immutable.
--   message_events: contact_id, recipient_id and metadata (nulled / emptied on erasure)
--   unsubscribes:   contact_id (nulled; the one-way hash stays)
-- Roles are discovered from the table ACLs (any non-owner role that may INSERT), like the
-- append-only block in 20261126182958_core_schema, so CI (no app role) is a no-op.
DO $$
DECLARE
  spec record;
  grantee_role oid;
BEGIN
  FOR spec IN
    SELECT * FROM (VALUES
      ('message_events', 'contact_id, recipient_id, metadata'),
      ('unsubscribes', 'contact_id')
    ) AS t(tbl, cols)
  LOOP
    FOR grantee_role IN
      SELECT DISTINCT acl.grantee
      FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) AS acl
      WHERE c.oid = format('public.%I', spec.tbl)::regclass
        AND acl.privilege_type = 'INSERT'
        AND acl.grantee <> c.relowner
        AND acl.grantee <> 0
    LOOP
      EXECUTE format('GRANT UPDATE (%s) ON TABLE public.%I TO %s', spec.cols, spec.tbl, grantee_role::regrole);
    END LOOP;
  END LOOP;
END
$$;
