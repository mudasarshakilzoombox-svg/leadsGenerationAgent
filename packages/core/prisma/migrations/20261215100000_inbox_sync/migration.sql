-- Inbox sync base (PRD SND-04, SND-08, ADR-0063). Additive only (expand).

-- CreateEnum
CREATE TYPE "inbound_kind" AS ENUM ('REPLY', 'AUTO_REPLY', 'OUT_OF_OFFICE', 'BOUNCE', 'UNSUBSCRIBE');

-- AlterTable: what an inbound message is, and attachment metadata (never the content).
ALTER TABLE "messages" ADD COLUMN "inbound_kind" "inbound_kind",
ADD COLUMN "attachments" JSONB;

-- AlterTable: inbox sync backoff.
ALTER TABLE "inbox_connections" ADD COLUMN "sync_failures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "sync_retry_at" TIMESTAMPTZ(3),
ADD COLUMN "sync_error_code" TEXT;

