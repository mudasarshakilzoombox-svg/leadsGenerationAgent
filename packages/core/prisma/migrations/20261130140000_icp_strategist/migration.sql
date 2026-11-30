-- P1.3 ICP Strategist (ICP-01..03, ADR-0042): ICP lineages and versioning, icp_generations.
-- Additive only (expand).
-- CreateEnum
CREATE TYPE "icp_generation_status" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED');
-- CreateEnum
CREATE TYPE "icp_generation_trigger" AS ENUM ('AUTO', 'MANUAL');
-- AlterEnum
ALTER TYPE "agent_type" ADD VALUE 'ICP_STRATEGIST';
-- AlterTable
-- Lineage: every version of one ICP shares the first version's id. Backfilled, then NOT NULL.
-- A trigger fills it for inserts that do not set it (older code during a rollback, ADR-0042).
ALTER TABLE "icps" ADD COLUMN "lineage_id" UUID;
UPDATE "icps" SET "lineage_id" = "id" WHERE "lineage_id" IS NULL;
ALTER TABLE "icps" ALTER COLUMN "lineage_id" SET NOT NULL;
CREATE FUNCTION icps_default_lineage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.lineage_id IS NULL THEN NEW.lineage_id := NEW.id; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER icps_default_lineage BEFORE INSERT ON "icps"
  FOR EACH ROW EXECUTE FUNCTION icps_default_lineage();
-- CreateTable
CREATE TABLE "icp_generations" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "business_profile_id" UUID NOT NULL,
    "status" "icp_generation_status" NOT NULL DEFAULT 'QUEUED',
    "trigger" "icp_generation_trigger" NOT NULL,
    "hints" JSONB NOT NULL DEFAULT '{}',
    "agent_run_id" UUID,
    "credits_milli" INTEGER NOT NULL DEFAULT 0,
    "credit_reservation_id" TEXT,
    "icp_ids" UUID[],
    "error_code" TEXT,
    "error_message" TEXT,
    "triggered_by_user_id" UUID,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "icp_generations_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE INDEX "icp_generations_workspace_id_business_profile_id_created_at_idx" ON "icp_generations"("workspace_id", "business_profile_id", "created_at" DESC);
-- CreateIndex
CREATE INDEX "icp_generations_status_updated_at_idx" ON "icp_generations"("status", "updated_at");
-- CreateIndex
CREATE UNIQUE INDEX "icp_generations_workspace_id_id_key" ON "icp_generations"("workspace_id", "id");
-- CreateIndex
CREATE INDEX "icps_workspace_id_lineage_id_idx" ON "icps"("workspace_id", "lineage_id");
-- AddForeignKey
ALTER TABLE "icp_generations" ADD CONSTRAINT "icp_generations_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "icp_generations" ADD CONSTRAINT "icp_generations_workspace_id_business_profile_id_fkey" FOREIGN KEY ("workspace_id", "business_profile_id") REFERENCES "business_profiles"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "icp_generations" ADD CONSTRAINT "icp_generations_workspace_id_agent_run_id_fkey" FOREIGN KEY ("workspace_id", "agent_run_id") REFERENCES "agent_runs"("workspace_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;


-- Hand-written: versioning invariants (ADR-0042) and checks.
-- At most one ACTIVE version per ICP lineage.
CREATE UNIQUE INDEX "icps_one_active_per_lineage" ON "icps" ("workspace_id", "lineage_id") WHERE "status" = 'ACTIVE' AND "deleted_at" IS NULL;
-- At most one open DRAFT successor (a new version being edited) per lineage.
CREATE UNIQUE INDEX "icps_one_draft_successor" ON "icps" ("workspace_id", "lineage_id") WHERE "status" = 'DRAFT' AND "previous_version_id" IS NOT NULL AND "deleted_at" IS NULL;
ALTER TABLE "icps" ADD CONSTRAINT "icps_version_check" CHECK ("version" >= 1);
ALTER TABLE "icp_generations" ADD CONSTRAINT "icp_generations_credits_milli_check" CHECK ("credits_milli" >= 0);
