-- P2.5: records management (DISC-05, DISC-06, CMP-03, ADR-0049). Additive only (expand).

-- AlterTable: optimistic concurrency for manual edits (If-Match).
ALTER TABLE "companies" ADD COLUMN     "row_version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "contacts" ADD COLUMN     "row_version" INTEGER NOT NULL DEFAULT 1;

-- Search (PRD DISC-05 AC2): trigram indexes serve ILIKE '%q%' on these columns (names already
-- have companies_name_trgm_idx and contacts_full_name_trgm_idx).
CREATE INDEX "contacts_email_trgm_idx" ON "contacts" USING GIN ("email" gin_trgm_ops);
CREATE INDEX "contacts_title_trgm_idx" ON "contacts" USING GIN ("title" gin_trgm_ops);
CREATE INDEX "companies_domain_trgm_idx" ON "companies" USING GIN ("domain" gin_trgm_ops);

-- Allowlisted grid filters and the name sort, on active rows only.
CREATE INDEX "contacts_email_status_active_idx" ON "contacts"("workspace_id", "email_status")
  WHERE "deleted_at" IS NULL;
CREATE INDEX "contacts_source_active_idx" ON "contacts"("workspace_id", "source")
  WHERE "deleted_at" IS NULL;
CREATE INDEX "contacts_country_active_idx" ON "contacts"("workspace_id", "country")
  WHERE "deleted_at" IS NULL;
CREATE INDEX "contacts_full_name_active_idx" ON "contacts"("workspace_id", "full_name", "id")
  WHERE "deleted_at" IS NULL;
CREATE INDEX "companies_industry_active_idx" ON "companies"("workspace_id", "industry")
  WHERE "deleted_at" IS NULL;
CREATE INDEX "companies_hq_country_active_idx" ON "companies"("workspace_id", "hq_country")
  WHERE "deleted_at" IS NULL;
CREATE INDEX "companies_employee_range_active_idx" ON "companies"("workspace_id", "employee_range")
  WHERE "deleted_at" IS NULL;
CREATE INDEX "companies_name_active_idx" ON "companies"("workspace_id", "name", "id")
  WHERE "deleted_at" IS NULL;

-- "Recently deleted" and the 30-day purge (records-deleted-purge).
CREATE INDEX "contacts_deleted_idx" ON "contacts"("workspace_id", "deleted_at")
  WHERE "deleted_at" IS NOT NULL;
CREATE INDEX "companies_deleted_idx" ON "companies"("workspace_id", "deleted_at")
  WHERE "deleted_at" IS NOT NULL;

ALTER TABLE "companies" ADD CONSTRAINT "companies_row_version_chk" CHECK ("row_version" >= 1);
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_row_version_chk" CHECK ("row_version" >= 1);
