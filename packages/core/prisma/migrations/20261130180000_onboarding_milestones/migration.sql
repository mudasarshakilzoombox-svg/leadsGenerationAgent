-- P1.4 Guided onboarding (WS-08, ADR-0043): milestones a member has seen ("shown once").
-- Additive only (expand).
-- CreateEnum
CREATE TYPE "milestone_key" AS ENUM ('FIRST_ICP_ACTIVATED');
-- CreateTable
CREATE TABLE "user_milestones" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "key" "milestone_key" NOT NULL,
    "seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "user_milestones_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE UNIQUE INDEX "user_milestones_workspace_id_id_key" ON "user_milestones"("workspace_id", "id");
-- CreateIndex
CREATE UNIQUE INDEX "user_milestones_workspace_id_user_id_key_key" ON "user_milestones"("workspace_id", "user_id", "key");
-- AddForeignKey
ALTER TABLE "user_milestones" ADD CONSTRAINT "user_milestones_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "user_milestones" ADD CONSTRAINT "user_milestones_workspace_id_user_id_fkey" FOREIGN KEY ("workspace_id", "user_id") REFERENCES "workspace_members"("workspace_id", "user_id") ON DELETE CASCADE ON UPDATE CASCADE;
