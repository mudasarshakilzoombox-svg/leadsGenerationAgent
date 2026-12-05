-- P2.8: lead scoring v1 (SCO-01 to SCO-05, ADR-0052). Additive only (expand).

-- AlterEnum: a tier override is part of the lead timeline (SCO-03).
ALTER TYPE "lead_activity_type" ADD VALUE 'TIER_OVERRIDDEN';

-- AlterTable: a tier chosen by a person (SCO-03). leads.tier keeps the effective tier, so every
-- tier filter and index reads one column; the computed tier stays in lead_scores.
ALTER TABLE "leads" ADD COLUMN "tier_override" "lead_tier",
ADD COLUMN "override_reason" TEXT,
ADD COLUMN "overridden_at" TIMESTAMPTZ(3),
-- Pending marker for the scoring job. The default marks every new lead (all admission paths)
-- and backfills the existing ones for their first scoring.
ADD COLUMN "score_requested_at" TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE "leads" ADD CONSTRAINT "leads_override_reason_len_chk"
  CHECK ("override_reason" IS NULL OR char_length("override_reason") <= 500);
ALTER TABLE "leads" ADD CONSTRAINT "leads_disqualified_reason_len_chk"
  CHECK ("disqualified_reason" IS NULL OR char_length("disqualified_reason") <= 500) NOT VALID;

-- CreateIndex: the scoring job's pending leads, and the rescore progress per ICP.
CREATE INDEX "leads_score_pending_idx" ON "leads"("workspace_id", "icp_id") WHERE "score_requested_at" IS NOT NULL;
