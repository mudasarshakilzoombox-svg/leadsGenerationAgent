-- P2.1: provider framework and credential vault (ADR-0044). Additive only (expand).
-- CreateEnum
CREATE TYPE "provider_call_status" AS ENUM ('SUCCESS', 'AUTH_FAILED', 'RATE_LIMITED', 'PROVIDER_ERROR', 'TIMEOUT', 'CIRCUIT_OPEN', 'INVALID_RESPONSE', 'REJECTED');

-- AlterTable
ALTER TABLE "provider_connections" ADD COLUMN     "last_error_message" TEXT,
ADD COLUMN     "last_tested_at" TIMESTAMPTZ(3),
ADD COLUMN     "secret_hint" TEXT;

-- CreateTable
CREATE TABLE "provider_calls" (
    "id" UUID NOT NULL,
    "workspace_id" UUID,
    "provider_connection_id" UUID,
    "provider" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "status" "provider_call_status" NOT NULL,
    "http_status" INTEGER,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "latency_ms" INTEGER NOT NULL DEFAULT 0,
    "units" INTEGER NOT NULL DEFAULT 0,
    "cost_micros" BIGINT,
    "actor_user_id" UUID,
    "entity_type" TEXT,
    "entity_id" TEXT,
    "background_job_id" UUID,
    "data_source_id" UUID,
    "error_code" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_calls_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "provider_calls_workspace_id_created_at_idx" ON "provider_calls"("workspace_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "provider_calls_provider_created_at_idx" ON "provider_calls"("provider", "created_at" DESC);

-- CreateIndex
CREATE INDEX "provider_calls_provider_connection_id_idx" ON "provider_calls"("provider_connection_id");

-- AddForeignKey
ALTER TABLE "provider_calls" ADD CONSTRAINT "provider_calls_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provider_calls" ADD CONSTRAINT "provider_calls_workspace_id_provider_connection_id_fkey" FOREIGN KEY ("workspace_id", "provider_connection_id") REFERENCES "provider_connections"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One active BYOK key per data provider and workspace (hand-written partial index; Prisma cannot
-- express it, see the comment on ProviderConnection).
CREATE UNIQUE INDEX "provider_connections_active_data_key" ON "provider_connections"("workspace_id", "provider")
  WHERE "revoked_at" IS NULL AND "category" = 'DATA';

-- Counters can never be negative.
ALTER TABLE "provider_calls" ADD CONSTRAINT "provider_calls_counters_chk"
  CHECK ("attempts" >= 0 AND "latency_ms" >= 0 AND "units" >= 0
         AND ("cost_micros" IS NULL OR "cost_micros" >= 0)
         AND ("http_status" IS NULL OR "http_status" BETWEEN 100 AND 599));

-- Revoked connections hold no credentials (crypto-shred on revoke).
ALTER TABLE "provider_connections" ADD CONSTRAINT "provider_connections_revoked_no_secret_chk"
  CHECK ("revoked_at" IS NULL OR "credentials_encrypted" IS NULL);
