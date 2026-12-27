-- P1.1 Website Analyst (BIZ-01..03, ADR-0041): agent_runs, crawled_pages and the analysis columns.
-- Additive only (expand). ai_runs.agent_run_id gets the foreign key deferred by ADR-0037.

-- CreateEnum
CREATE TYPE "analysis_source" AS ENUM ('CRAWL', 'PASTED_TEXT');

-- CreateEnum
CREATE TYPE "page_type" AS ENUM ('HOME', 'ABOUT', 'PRODUCT', 'SERVICE', 'PRICING', 'CASE_STUDY', 'BLOG', 'CONTACT', 'OTHER');

-- CreateEnum
CREATE TYPE "agent_type" AS ENUM ('WEBSITE_ANALYST');

-- AlterTable
ALTER TABLE "website_analyses" ADD COLUMN     "agent_run_id" UUID,
ADD COLUMN     "credit_reservation_id" TEXT,
ADD COLUMN     "credits_milli" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "source" "analysis_source" NOT NULL DEFAULT 'CRAWL';

-- CreateTable
CREATE TABLE "crawled_pages" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "analysis_id" UUID NOT NULL,
    "business_profile_id" UUID NOT NULL,
    "url" TEXT NOT NULL,
    "page_type" "page_type" NOT NULL,
    "title" TEXT,
    "content_text" TEXT,
    "content_hash" CHAR(64) NOT NULL,
    "http_status" INTEGER NOT NULL,
    "hidden_text_found" BOOLEAN NOT NULL DEFAULT false,
    "fetched_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "crawled_pages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_runs" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "agent_type" "agent_type" NOT NULL,
    "status" "job_status" NOT NULL DEFAULT 'QUEUED',
    "entity_type" TEXT NOT NULL,
    "entity_id" UUID NOT NULL,
    "steps" JSONB NOT NULL DEFAULT '[]',
    "total_cost_micros" BIGINT NOT NULL DEFAULT 0,
    "created_by_user_id" UUID,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "agent_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "crawled_pages_workspace_id_analysis_id_idx" ON "crawled_pages"("workspace_id", "analysis_id");

-- CreateIndex
CREATE UNIQUE INDEX "crawled_pages_workspace_id_id_key" ON "crawled_pages"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "crawled_pages_analysis_id_url_key" ON "crawled_pages"("analysis_id", "url");

-- CreateIndex
CREATE INDEX "agent_runs_workspace_id_entity_type_entity_id_idx" ON "agent_runs"("workspace_id", "entity_type", "entity_id");

-- CreateIndex
CREATE UNIQUE INDEX "agent_runs_workspace_id_id_key" ON "agent_runs"("workspace_id", "id");

-- CreateIndex
CREATE INDEX "ai_runs_agent_run_id_idx" ON "ai_runs"("agent_run_id");

-- AddForeignKey
ALTER TABLE "website_analyses" ADD CONSTRAINT "website_analyses_workspace_id_agent_run_id_fkey" FOREIGN KEY ("workspace_id", "agent_run_id") REFERENCES "agent_runs"("workspace_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crawled_pages" ADD CONSTRAINT "crawled_pages_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crawled_pages" ADD CONSTRAINT "crawled_pages_workspace_id_analysis_id_fkey" FOREIGN KEY ("workspace_id", "analysis_id") REFERENCES "website_analyses"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "crawled_pages" ADD CONSTRAINT "crawled_pages_workspace_id_business_profile_id_fkey" FOREIGN KEY ("workspace_id", "business_profile_id") REFERENCES "business_profiles"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_runs" ADD CONSTRAINT "ai_runs_workspace_id_agent_run_id_fkey" FOREIGN KEY ("workspace_id", "agent_run_id") REFERENCES "agent_runs"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Hand-written: checks and partial indexes (declared in schema comments).
ALTER TABLE "website_analyses" ADD CONSTRAINT "website_analyses_credits_milli_check" CHECK ("credits_milli" >= 0);
ALTER TABLE "crawled_pages" ADD CONSTRAINT "crawled_pages_http_status_check" CHECK ("http_status" BETWEEN 100 AND 599);
ALTER TABLE "crawled_pages" ADD CONSTRAINT "crawled_pages_content_size_check" CHECK ("content_text" IS NULL OR length("content_text") <= 100000);
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_total_cost_check" CHECK ("total_cost_micros" >= 0);

-- Content purge (maintenance reconciler): analyses whose page text is due for removal.
CREATE INDEX "website_analyses_content_purge_idx" ON "website_analyses" ("content_purge_after") WHERE "content_purge_after" IS NOT NULL;
-- Pages that still hold text.
CREATE INDEX "crawled_pages_with_text_idx" ON "crawled_pages" ("analysis_id") WHERE "content_text" IS NOT NULL;
