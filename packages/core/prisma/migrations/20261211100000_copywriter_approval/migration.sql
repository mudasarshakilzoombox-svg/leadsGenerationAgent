-- Copywriter drafts, lint and launch approval (P3.3, ADR-0058). Additive only (expand).

-- A generation that could not produce a usable draft (credit released, the user can retry).
ALTER TYPE "draft_status" ADD VALUE 'GENERATION_FAILED';

-- CreateEnum: where a draft's text came from (L1 Copywriter or the L0 step template).
CREATE TYPE "draft_origin" AS ENUM ('AI', 'TEMPLATE');

-- AlterTable: lint results, the regenerate instruction, the credit reservation and failures.
ALTER TABLE "message_drafts"
  ADD COLUMN "origin" "draft_origin" NOT NULL DEFAULT 'AI',
  ADD COLUMN "has_blocking_issues" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "instructions" TEXT,
  ADD COLUMN "credit_reservation_id" UUID,
  ADD COLUMN "failure_code" TEXT,
  ADD COLUMN "edited_at" TIMESTAMPTZ(3);

-- AlterTable: draft generation can pause for lack of credits while the campaign is still a Draft.
ALTER TABLE "campaigns"
  ADD COLUMN "generation_paused_reason" "campaign_pause_reason",
  ADD COLUMN "generation_paused_at" TIMESTAMPTZ(3);
