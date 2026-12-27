-- P2.2 credit ledger (ADR-0046). Expand-only.

-- AlterTable
ALTER TABLE "usage_ledger" ADD COLUMN "release_reason" TEXT;

-- Credit history: newest first per workspace (uuidv7 ids are time-ordered).
CREATE INDEX "usage_ledger_credit_history_idx" ON "usage_ledger"("workspace_id", "id" DESC) WHERE (metric = 'CREDITS');
