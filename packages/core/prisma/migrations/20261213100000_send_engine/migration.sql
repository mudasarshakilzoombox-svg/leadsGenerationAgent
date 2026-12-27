-- Scheduler and send engine (PRD SND-01 to SND-03, ADR-0060, ADR-0023).
-- Additive only (expand).

-- AlterTable: why the last scheduled send was held or skipped (SND-02 AC2).
ALTER TABLE "campaign_recipients" ADD COLUMN "last_block_reason" TEXT,
ADD COLUMN "last_block_at" TIMESTAMPTZ(3);

-- CreateIndex: sends per mailbox per day for the scheduler's caps.
CREATE INDEX "messages_outbound_mailbox_day_idx" ON "messages"("inbox_connection_id", "created_at") WHERE direction = 'OUTBOUND';
