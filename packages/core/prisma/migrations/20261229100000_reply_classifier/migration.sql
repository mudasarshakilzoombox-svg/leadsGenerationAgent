-- Reply classifier and automatic actions (PRD INB-02, INB-03, ADR-0065).
-- Additive only (expand): a lead stage, the actions of a classification, tasks and two partial
-- indexes. The new enum value is not used in this migration.
-- CreateEnum
CREATE TYPE "task_type" AS ENUM ('RESPOND_TO_REPLY', 'REVIEW_CLASSIFICATION');

-- CreateEnum
CREATE TYPE "task_status" AS ENUM ('OPEN', 'DONE', 'DISMISSED');

-- AlterEnum
ALTER TYPE "lead_stage" ADD VALUE 'NOT_INTERESTED';

-- AlterTable
ALTER TABLE "reply_classifications" ADD COLUMN     "actions" JSONB NOT NULL DEFAULT '[]';

-- CreateTable
CREATE TABLE "tasks" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "type" "task_type" NOT NULL,
    "status" "task_status" NOT NULL DEFAULT 'OPEN',
    "conversation_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "assignee_user_id" UUID,
    "notify_requested_at" TIMESTAMPTZ(3),
    "notified_at" TIMESTAMPTZ(3),
    "completed_at" TIMESTAMPTZ(3),
    "completed_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "tasks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "tasks_workspace_id_status_assignee_user_id_idx" ON "tasks"("workspace_id", "status", "assignee_user_id");

-- CreateIndex
CREATE INDEX "tasks_workspace_id_conversation_id_idx" ON "tasks"("workspace_id", "conversation_id");

-- CreateIndex
CREATE INDEX "tasks_workspace_id_message_id_idx" ON "tasks"("workspace_id", "message_id");

-- CreateIndex
CREATE INDEX "tasks_notify_pending_idx" ON "tasks"("notify_requested_at") WHERE (notify_requested_at IS NOT NULL);

-- CreateIndex
CREATE UNIQUE INDEX "tasks_workspace_id_id_key" ON "tasks"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "tasks_one_open_key" ON "tasks"("conversation_id", "type") WHERE (status = 'OPEN');

-- CreateIndex
CREATE INDEX "messages_inbound_recent_idx" ON "messages"("created_at") WHERE (direction = 'INBOUND');

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_workspace_id_conversation_id_fkey" FOREIGN KEY ("workspace_id", "conversation_id") REFERENCES "conversations"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_workspace_id_message_id_fkey" FOREIGN KEY ("workspace_id", "message_id") REFERENCES "messages"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_assignee_user_id_fkey" FOREIGN KEY ("assignee_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
