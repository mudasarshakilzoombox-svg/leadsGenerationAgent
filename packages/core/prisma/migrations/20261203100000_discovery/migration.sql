-- P2.3: prospect discovery runs (DISC-02/03, ADR-0047). Additive only (expand).
-- CreateEnum
CREATE TYPE "discovery_run_status" AS ENUM ('PLANNED', 'AWAITING_CONFIRMATION', 'QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'CANCELED');








-- AlterTable
ALTER TABLE "leads" ADD COLUMN     "discovery_run_id" UUID;

-- CreateTable
CREATE TABLE "discovery_runs" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "business_profile_id" UUID NOT NULL,
    "icp_id" UUID NOT NULL,
    "persona_ids" UUID[],
    "provider" TEXT NOT NULL,
    "provider_connection_id" UUID,
    "status" "discovery_run_status" NOT NULL DEFAULT 'PLANNED',
    "query_plan" JSONB NOT NULL,
    "estimate" JSONB,
    "estimate_error" JSONB,
    "requires_confirmation" BOOLEAN NOT NULL DEFAULT false,
    "confirmed_at" TIMESTAMPTZ(3),
    "candidates" JSONB,
    "data_source_id" UUID,
    "companies_total" INTEGER NOT NULL DEFAULT 0,
    "companies_processed" INTEGER NOT NULL DEFAULT 0,
    "results_found" INTEGER NOT NULL DEFAULT 0,
    "results_new" INTEGER NOT NULL DEFAULT 0,
    "results_duplicate" INTEGER NOT NULL DEFAULT 0,
    "results_suppressed" INTEGER NOT NULL DEFAULT 0,
    "results_excluded" INTEGER NOT NULL DEFAULT 0,
    "cancel_requested_at" TIMESTAMPTZ(3),
    "recoveries" INTEGER NOT NULL DEFAULT 0,
    "created_by_user_id" UUID,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "error_code" TEXT,
    "error_message" TEXT,
    "row_version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "discovery_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "discovery_runs_workspace_id_created_at_idx" ON "discovery_runs"("workspace_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "discovery_runs_status_updated_at_idx" ON "discovery_runs"("status", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "discovery_runs_workspace_id_id_key" ON "discovery_runs"("workspace_id", "id");

-- CreateIndex
CREATE INDEX "leads_workspace_id_discovery_run_id_idx" ON "leads"("workspace_id", "discovery_run_id");

-- AddForeignKey
ALTER TABLE "leads" ADD CONSTRAINT "leads_workspace_id_discovery_run_id_fkey" FOREIGN KEY ("workspace_id", "discovery_run_id") REFERENCES "discovery_runs"("workspace_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "discovery_runs" ADD CONSTRAINT "discovery_runs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "discovery_runs" ADD CONSTRAINT "discovery_runs_workspace_id_business_profile_id_fkey" FOREIGN KEY ("workspace_id", "business_profile_id") REFERENCES "business_profiles"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "discovery_runs" ADD CONSTRAINT "discovery_runs_workspace_id_icp_id_fkey" FOREIGN KEY ("workspace_id", "icp_id") REFERENCES "icps"("workspace_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- At most one QUEUED or RUNNING discovery run per ICP (hand-written partial unique; see the
-- comment on DiscoveryRun).
CREATE UNIQUE INDEX "discovery_runs_one_active_per_icp" ON "discovery_runs"("workspace_id", "icp_id")
  WHERE "status" IN ('QUEUED', 'RUNNING');

-- Counters and limits can never be negative.
ALTER TABLE "discovery_runs" ADD CONSTRAINT "discovery_runs_counters_chk" CHECK (
  "companies_total" >= 0 AND "companies_processed" >= 0 AND "results_found" >= 0
  AND "results_new" >= 0 AND "results_duplicate" >= 0 AND "results_suppressed" >= 0
  AND "results_excluded" >= 0 AND "recoveries" >= 0
);

-- Name + company dedupe for discovered contacts (DISC-03 AC2; see the comment on Contact).
CREATE INDEX "contacts_name_company_idx" ON "contacts"("workspace_id", "company_id", lower("first_name"), lower("last_name"))
  WHERE "deleted_at" IS NULL;
