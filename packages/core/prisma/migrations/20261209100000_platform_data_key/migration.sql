-- Platform Hunter key as a fallback (owner decision 2026-12-06, ADR-0055). Additive only (expand).

-- CreateEnum: whose data-provider key a call uses.
CREATE TYPE "data_credential_source" AS ENUM ('BYOK', 'PLATFORM');

-- AlterTable: a discovery run keeps the key source it was confirmed with. Existing runs all used
-- the workspace's own key.
ALTER TABLE "discovery_runs"
  ADD COLUMN "credential_source" "data_credential_source" NOT NULL DEFAULT 'BYOK';
