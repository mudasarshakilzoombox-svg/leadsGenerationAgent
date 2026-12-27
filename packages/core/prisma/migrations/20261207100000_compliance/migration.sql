-- P2.7: compliance part 1, suppression lists and country policy (CMP-01, CMP-02, ADR-0051).
-- Additive only (expand). The country policy lives in workspaces.settings (no table).

-- AlterEnum: verifier results INVALID / DISPOSABLE suppress the address (owner decision P2.6).
ALTER TYPE "suppression_reason" ADD VALUE 'INVALID_ADDRESS';

-- AlterTable: why an entry exists, shown in the suppression list.
ALTER TABLE "suppressions" ADD COLUMN "note" TEXT;

-- CreateIndex: newest-first keyset list.
CREATE INDEX "suppressions_list_idx" ON "suppressions"("workspace_id", "created_at" DESC, "id");

-- Search (PRD CMP-01 AC1): trigram indexes serve ILIKE '%q%' on the address and the domain.
CREATE INDEX "suppressions_email_trgm_idx" ON "suppressions" USING GIN ("email_normalized" gin_trgm_ops);
CREATE INDEX "suppressions_domain_trgm_idx" ON "suppressions" USING GIN ("domain" gin_trgm_ops);
