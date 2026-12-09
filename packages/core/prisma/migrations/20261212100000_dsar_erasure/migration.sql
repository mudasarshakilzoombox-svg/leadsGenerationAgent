-- Data subject requests and the erasure design (PRD CMP-04, ADR-0059, Gate 2 R2/R3/R5).
-- Additive only (expand).

-- CreateEnum
CREATE TYPE "dsar_type" AS ENUM ('ACCESS', 'ERASURE', 'OBJECTION');

-- CreateEnum
CREATE TYPE "dsar_status" AS ENUM ('RECEIVED', 'VERIFYING', 'IN_PROGRESS', 'COMPLETED', 'REJECTED');

-- AlterTable: an erasure redacts the sender address of a kept message (counts stay correct).
ALTER TABLE "messages" ALTER COLUMN "from_email" DROP NOT NULL;

-- CreateTable
CREATE TABLE "dsar_requests" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "type" "dsar_type" NOT NULL,
    "status" "dsar_status" NOT NULL DEFAULT 'RECEIVED',
    "requester_email_hash" BYTEA NOT NULL,
    "requester_email_encrypted" BYTEA,
    "key_version" INTEGER,
    "received_at" TIMESTAMPTZ(3) NOT NULL,
    "due_at" TIMESTAMPTZ(3) NOT NULL,
    "identity_confirmed_at" TIMESTAMPTZ(3),
    "identity_confirmed_by_user_id" UUID,
    "completed_at" TIMESTAMPTZ(3),
    "handled_by_user_id" UUID,
    "rejected_at" TIMESTAMPTZ(3),
    "rejection_reason" TEXT,
    "exported_at" TIMESTAMPTZ(3),
    "result" JSONB NOT NULL DEFAULT '{}',
    "notes" TEXT,
    "journaled_at" TIMESTAMPTZ(3),
    "address_cleared_at" TIMESTAMPTZ(3),
    "created_by_user_id" UUID,
    "row_version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "dsar_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "dsar_requests_notes_len_chk" CHECK ("notes" IS NULL OR char_length("notes") <= 2000),
    CONSTRAINT "dsar_requests_rejection_reason_len_chk" CHECK ("rejection_reason" IS NULL OR char_length("rejection_reason") <= 500),
    CONSTRAINT "dsar_requests_due_after_received_chk" CHECK ("due_at" > "received_at"),
    -- The encrypted address and its key version are set and cleared together.
    CONSTRAINT "dsar_requests_key_version_chk" CHECK (("requester_email_encrypted" IS NULL) = ("key_version" IS NULL))
);

-- CreateIndex
CREATE INDEX "dsar_requests_workspace_id_status_due_at_idx" ON "dsar_requests"("workspace_id", "status", "due_at");

-- CreateIndex
CREATE INDEX "dsar_requests_workspace_id_requester_email_hash_idx" ON "dsar_requests"("workspace_id", "requester_email_hash");

-- CreateIndex
CREATE UNIQUE INDEX "dsar_requests_workspace_id_id_key" ON "dsar_requests"("workspace_id", "id");

-- CreateIndex: one open request per address and type.
CREATE UNIQUE INDEX "dsar_requests_one_open_key" ON "dsar_requests"("workspace_id", "requester_email_hash", "type") WHERE (status IN ('RECEIVED', 'VERIFYING', 'IN_PROGRESS'));

-- AddForeignKey
ALTER TABLE "dsar_requests" ADD CONSTRAINT "dsar_requests_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Gate 2 R5: indexes for the per-contact foreign keys, so a contact delete (erasure, purge) and the
-- workspace purge do not scan these tables row by row. The tables are small or empty today.
CREATE INDEX "campaign_recipients_workspace_id_contact_id_idx" ON "campaign_recipients"("workspace_id", "contact_id");
CREATE INDEX "campaign_recipients_workspace_id_lead_id_idx" ON "campaign_recipients"("workspace_id", "lead_id");
CREATE INDEX "conversations_workspace_id_contact_id_idx" ON "conversations"("workspace_id", "contact_id");
CREATE INDEX "email_verifications_workspace_id_contact_id_idx" ON "email_verifications"("workspace_id", "contact_id");
CREATE INDEX "meetings_workspace_id_contact_id_idx" ON "meetings"("workspace_id", "contact_id");
CREATE INDEX "meetings_workspace_id_lead_id_idx" ON "meetings"("workspace_id", "lead_id");
CREATE INDEX "message_drafts_workspace_id_recipient_id_idx" ON "message_drafts"("workspace_id", "recipient_id");
CREATE INDEX "message_events_workspace_id_contact_id_idx" ON "message_events"("workspace_id", "contact_id");
CREATE INDEX "message_events_workspace_id_recipient_id_idx" ON "message_events"("workspace_id", "recipient_id");
CREATE INDEX "message_events_workspace_id_message_id_idx" ON "message_events"("workspace_id", "message_id");
CREATE INDEX "messages_workspace_id_contact_id_idx" ON "messages"("workspace_id", "contact_id");
CREATE INDEX "unsubscribes_workspace_id_contact_id_idx" ON "unsubscribes"("workspace_id", "contact_id");
CREATE INDEX "unsubscribes_workspace_id_message_id_idx" ON "unsubscribes"("workspace_id", "message_id");
