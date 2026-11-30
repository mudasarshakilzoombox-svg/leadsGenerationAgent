-- P1.2 Business profiles editor (BIZ-04..06): archive a profile to free a plan slot. Additive only (expand).
ALTER TABLE "business_profiles" ADD COLUMN "archived_at" TIMESTAMPTZ(3);

-- Plan-limit counts (non-archived, non-deleted profiles per workspace).
CREATE INDEX "business_profiles_active_idx" ON "business_profiles" ("workspace_id") WHERE "deleted_at" IS NULL AND "archived_at" IS NULL;
