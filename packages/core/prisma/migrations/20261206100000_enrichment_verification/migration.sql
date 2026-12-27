-- P2.6: enrichment and email verification (ENR-01 to ENR-04 basic, ADR-0050). Additive only (expand).

-- CreateEnum
CREATE TYPE "email_verification_result" AS ENUM ('VALID', 'INVALID', 'CATCH_ALL', 'UNKNOWN', 'DISPOSABLE', 'ROLE');

-- CreateEnum
CREATE TYPE "research_fact_type" AS ENUM ('NEWS', 'HIRING', 'FUNDING', 'PRODUCT_LAUNCH', 'TECH_STACK', 'CONTENT', 'PARTNERSHIP', 'AWARD', 'OTHER');

-- CreateEnum
CREATE TYPE "research_outcome" AS ENUM ('FOUND', 'NONE', 'UNREACHABLE', 'BLOCKED');

-- AlterTable
ALTER TABLE "companies" ADD COLUMN     "enrichment_requested_at" TIMESTAMPTZ(3),
ADD COLUMN     "research_outcome" "research_outcome",
ADD COLUMN     "research_requested_at" TIMESTAMPTZ(3),
ADD COLUMN     "researched_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "contacts" ADD COLUMN     "email_confidence" SMALLINT,
ADD COLUMN     "email_search_requested_at" TIMESTAMPTZ(3),
ADD COLUMN     "verification_requested_at" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "email_verifications" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "email_normalized" TEXT NOT NULL,
    "contact_id" UUID,
    "provider" TEXT NOT NULL,
    "result" "email_verification_result" NOT NULL,
    "sub_status" TEXT,
    "raw" JSONB NOT NULL DEFAULT '{}',
    "checked_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "cost_micros" BIGINT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_verifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "research_facts" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "company_id" UUID NOT NULL,
    "type" "research_fact_type" NOT NULL,
    "statement" TEXT NOT NULL,
    "source_url" TEXT NOT NULL,
    "source_title" TEXT,
    "published_at" TIMESTAMPTZ(3),
    "retrieved_at" TIMESTAMPTZ(3) NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "confidence" DECIMAL(3,2),
    "ai_run_id" UUID,
    "created_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "research_facts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "email_verifications_workspace_id_email_normalized_checked_a_idx" ON "email_verifications"("workspace_id", "email_normalized", "checked_at" DESC);

-- CreateIndex
CREATE INDEX "email_verifications_checked_at_idx" ON "email_verifications"("checked_at");

-- CreateIndex
CREATE UNIQUE INDEX "email_verifications_workspace_id_id_key" ON "email_verifications"("workspace_id", "id");

-- CreateIndex
CREATE INDEX "research_facts_workspace_id_company_id_expires_at_idx" ON "research_facts"("workspace_id", "company_id", "expires_at");

-- CreateIndex
CREATE INDEX "research_facts_expires_at_idx" ON "research_facts"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "research_facts_workspace_id_id_key" ON "research_facts"("workspace_id", "id");

-- AddForeignKey
ALTER TABLE "email_verifications" ADD CONSTRAINT "email_verifications_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_verifications" ADD CONSTRAINT "email_verifications_workspace_id_contact_id_fkey" FOREIGN KEY ("workspace_id", "contact_id") REFERENCES "contacts"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "research_facts" ADD CONSTRAINT "research_facts_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "research_facts" ADD CONSTRAINT "research_facts_workspace_id_company_id_fkey" FOREIGN KEY ("workspace_id", "company_id") REFERENCES "companies"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Sanity checks (ADR-0050).
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_email_confidence_chk"
  CHECK ("email_confidence" IS NULL OR "email_confidence" BETWEEN 0 AND 100);
ALTER TABLE "research_facts" ADD CONSTRAINT "research_facts_statement_len_chk"
  CHECK (char_length("statement") BETWEEN 1 AND 280);
ALTER TABLE "research_facts" ADD CONSTRAINT "research_facts_source_url_chk"
  CHECK ("source_url" ~* '^https?://');

-- Pending markers: the stale-request reconcilers and the "in progress" UI read only set rows.
CREATE INDEX "contacts_verification_pending_idx" ON "contacts"("verification_requested_at")
  WHERE "verification_requested_at" IS NOT NULL;
CREATE INDEX "contacts_email_search_pending_idx" ON "contacts"("email_search_requested_at")
  WHERE "email_search_requested_at" IS NOT NULL;
CREATE INDEX "companies_enrichment_pending_idx" ON "companies"("enrichment_requested_at")
  WHERE "enrichment_requested_at" IS NOT NULL;
CREATE INDEX "companies_research_pending_idx" ON "companies"("research_requested_at")
  WHERE "research_requested_at" IS NOT NULL;
