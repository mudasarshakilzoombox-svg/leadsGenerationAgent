-- Unified inbox, replies and suggested replies (PRD INB-04, INB-05, MTG-01, ADR-0066).
-- Additive only (expand): replies written by people, AI suggestions, the reply a message was sent
-- for, personal booking links and an index for the assignee filter.
-- CreateEnum
CREATE TYPE "reply_status" AS ENUM ('QUEUED', 'SENT', 'FAILED', 'BLOCKED');

-- CreateEnum
CREATE TYPE "suggestion_status" AS ENUM ('PENDING', 'READY', 'FAILED');

-- AlterTable. No foreign key on purpose: conversation_replies references messages, and a cycle would
-- take both tables out of the batched workspace purge (ADR-0038).
ALTER TABLE "messages" ADD COLUMN     "reply_id" UUID;

-- AlterTable
ALTER TABLE "workspace_members" ADD COLUMN     "booking_url" TEXT;

-- CreateTable
CREATE TABLE "conversation_replies" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "answered_message_id" UUID NOT NULL,
    "author_user_id" UUID,
    "body_text" TEXT,
    "status" "reply_status" NOT NULL DEFAULT 'QUEUED',
    "reason_code" TEXT,
    "idempotency_key" TEXT NOT NULL,
    "sent_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "conversation_replies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "reply_suggestions" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "suggestion_status" NOT NULL DEFAULT 'PENDING',
    "body_text" TEXT,
    "instructions" TEXT,
    "failure_code" TEXT,
    "requested_by_user_id" UUID,
    "credit_reservation_id" UUID,
    "ai_run_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "reply_suggestions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "conversation_replies_workspace_id_conversation_id_created_a_idx" ON "conversation_replies"("workspace_id", "conversation_id", "created_at");

-- CreateIndex
CREATE INDEX "conversation_replies_workspace_id_answered_message_id_idx" ON "conversation_replies"("workspace_id", "answered_message_id");

-- CreateIndex
CREATE INDEX "conversation_replies_queued_idx" ON "conversation_replies"("updated_at") WHERE (status = 'QUEUED');

-- CreateIndex
CREATE UNIQUE INDEX "conversation_replies_workspace_id_id_key" ON "conversation_replies"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "conversation_replies_workspace_id_idempotency_key_key" ON "conversation_replies"("workspace_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "reply_suggestions_pending_idx" ON "reply_suggestions"("updated_at") WHERE (status = 'PENDING');

-- CreateIndex
CREATE UNIQUE INDEX "reply_suggestions_workspace_id_id_key" ON "reply_suggestions"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "reply_suggestions_workspace_id_message_id_version_key" ON "reply_suggestions"("workspace_id", "message_id", "version");

-- CreateIndex
CREATE UNIQUE INDEX "reply_suggestions_one_pending_key" ON "reply_suggestions"("message_id") WHERE (status = 'PENDING');

-- CreateIndex
CREATE INDEX "conversations_workspace_id_assigned_user_id_last_message_at_idx" ON "conversations"("workspace_id", "assigned_user_id", "last_message_at" DESC);

-- CreateIndex
CREATE INDEX "messages_workspace_id_reply_id_idx" ON "messages"("workspace_id", "reply_id");

-- CreateIndex
CREATE UNIQUE INDEX "messages_reply_once_key" ON "messages"("reply_id") WHERE (direction = 'OUTBOUND' AND status <> 'FAILED');

-- AddForeignKey
ALTER TABLE "conversation_replies" ADD CONSTRAINT "conversation_replies_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_replies" ADD CONSTRAINT "conversation_replies_workspace_id_conversation_id_fkey" FOREIGN KEY ("workspace_id", "conversation_id") REFERENCES "conversations"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_replies" ADD CONSTRAINT "conversation_replies_workspace_id_answered_message_id_fkey" FOREIGN KEY ("workspace_id", "answered_message_id") REFERENCES "messages"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conversation_replies" ADD CONSTRAINT "conversation_replies_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reply_suggestions" ADD CONSTRAINT "reply_suggestions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reply_suggestions" ADD CONSTRAINT "reply_suggestions_workspace_id_message_id_fkey" FOREIGN KEY ("workspace_id", "message_id") REFERENCES "messages"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
