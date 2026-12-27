-- Apollo as a second data provider and the default data provider (owner decision 2026-12-07,
-- ADR-0056). Additive only (expand).

-- AlterTable: an Owner or Admin can mark one data-provider key as the workspace's default. Until
-- one is marked, the oldest live key is the default (computed, never written).
ALTER TABLE "provider_connections" ADD COLUMN "is_default" BOOLEAN NOT NULL DEFAULT false;

-- At most one marked default among a workspace's live data keys (hand-written partial index;
-- Prisma cannot express it, see the comment on ProviderConnection).
CREATE UNIQUE INDEX "provider_connections_one_default_data" ON "provider_connections"("workspace_id")
  WHERE "is_default" AND "revoked_at" IS NULL AND "category" = 'DATA';
