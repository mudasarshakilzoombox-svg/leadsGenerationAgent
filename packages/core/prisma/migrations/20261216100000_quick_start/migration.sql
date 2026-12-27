-- Quick start, approve all that pass and lead refill (PRD CAM-13, CAM-14, APR-01 AC5, ADR-0064).
-- Additive only (expand).
-- CreateEnum
CREATE TYPE "lead_run_kind" AS ENUM ('QUICK_START', 'REFILL');

-- CreateEnum
CREATE TYPE "lead_run_status" AS ENUM ('FINDING', 'PREPARING', 'ENROLLING', 'DRAFTING', 'DONE', 'FAILED', 'CANCELED');

-- AlterTable
ALTER TABLE "message_drafts" ADD COLUMN     "injection_suspected" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "campaign_lead_runs" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "campaign_id" UUID NOT NULL,
    "kind" "lead_run_kind" NOT NULL,
    "status" "lead_run_status" NOT NULL DEFAULT 'FINDING',
    "discovery_run_id" UUID NOT NULL,
    "actor_user_id" UUID NOT NULL,
    "tiers" TEXT[],
    "credit_budget" INTEGER,
    "preparing_since" TIMESTAMPTZ(3),
    "found" INTEGER NOT NULL DEFAULT 0,
    "enrolled" INTEGER NOT NULL DEFAULT 0,
    "drafts_queued" INTEGER NOT NULL DEFAULT 0,
    "failure_code" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "finished_at" TIMESTAMPTZ(3),

    CONSTRAINT "campaign_lead_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "campaign_lead_runs_workspace_id_campaign_id_created_at_idx" ON "campaign_lead_runs"("workspace_id", "campaign_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "campaign_lead_runs_status_updated_at_idx" ON "campaign_lead_runs"("status", "updated_at");

-- CreateIndex
CREATE INDEX "campaign_lead_runs_workspace_id_discovery_run_id_idx" ON "campaign_lead_runs"("workspace_id", "discovery_run_id");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_lead_runs_workspace_id_id_key" ON "campaign_lead_runs"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "campaign_lead_runs_one_open_key" ON "campaign_lead_runs"("campaign_id") WHERE (status IN ('FINDING', 'PREPARING', 'ENROLLING', 'DRAFTING'));

-- AddForeignKey
ALTER TABLE "campaign_lead_runs" ADD CONSTRAINT "campaign_lead_runs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_lead_runs" ADD CONSTRAINT "campaign_lead_runs_workspace_id_campaign_id_fkey" FOREIGN KEY ("workspace_id", "campaign_id") REFERENCES "campaigns"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_lead_runs" ADD CONSTRAINT "campaign_lead_runs_workspace_id_discovery_run_id_fkey" FOREIGN KEY ("workspace_id", "discovery_run_id") REFERENCES "discovery_runs"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

