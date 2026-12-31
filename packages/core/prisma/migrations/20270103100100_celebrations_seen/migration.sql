-- P6.2 (ADR-0072): workspaces that launched or booked before this release get no late card.
INSERT INTO "user_milestones" ("id", "workspace_id", "user_id", "key")
SELECT uuidv7(), m."workspace_id", m."user_id", 'FIRST_CAMPAIGN_LAUNCHED'
FROM "workspace_members" m
WHERE EXISTS (
  SELECT 1 FROM "campaigns" c
  WHERE c."workspace_id" = m."workspace_id" AND c."launched_at" IS NOT NULL
)
ON CONFLICT ("workspace_id", "user_id", "key") DO NOTHING;

INSERT INTO "user_milestones" ("id", "workspace_id", "user_id", "key")
SELECT uuidv7(), m."workspace_id", m."user_id", 'FIRST_MEETING_BOOKED'
FROM "workspace_members" m
WHERE EXISTS (SELECT 1 FROM "meetings" t WHERE t."workspace_id" = m."workspace_id")
ON CONFLICT ("workspace_id", "user_id", "key") DO NOTHING;
