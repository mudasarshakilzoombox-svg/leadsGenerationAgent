-- P2.4: CSV import (DISC-04, ADR-0030, ADR-0048). Additive only (expand): attestation columns become
-- nullable while mapping, with a CHECK from QUEUED on.
-- AlterEnum
ALTER TYPE "import_status" ADD VALUE 'EXPIRED';

-- AlterTable
ALTER TABLE "import_batches" ADD COLUMN     "columns" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "data_source_id" UUID,
ADD COLUMN     "encoding" TEXT,
ADD COLUMN     "error_code" TEXT,
ADD COLUMN     "error_message" TEXT,
ADD COLUMN     "icp_id" UUID,
ADD COLUMN     "recoveries" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "rows_duplicate" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "rows_processed" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "rows_suppressed" INTEGER NOT NULL DEFAULT 0,
ALTER COLUMN "lawful_basis" DROP NOT NULL,
ALTER COLUMN "source_description" DROP NOT NULL,
ALTER COLUMN "attested_by_user_id" DROP NOT NULL,
ALTER COLUMN "attested_at" DROP NOT NULL;

-- AlterTable
ALTER TABLE "leads" ADD COLUMN     "import_batch_id" UUID;

-- CreateIndex
CREATE INDEX "import_batches_status_updated_at_idx" ON "import_batches"("status", "updated_at");

-- CreateIndex
CREATE INDEX "leads_workspace_id_import_batch_id_idx" ON "leads"("workspace_id", "import_batch_id");

-- AddForeignKey
ALTER TABLE "leads" ADD CONSTRAINT "leads_workspace_id_import_batch_id_fkey" FOREIGN KEY ("workspace_id", "import_batch_id") REFERENCES "import_batches"("workspace_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_workspace_id_icp_id_fkey" FOREIGN KEY ("workspace_id", "icp_id") REFERENCES "icps"("workspace_id", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- At most one import QUEUED or PROCESSING per workspace (hand-written partial unique; see the
-- comment on ImportBatch).
CREATE UNIQUE INDEX "import_batches_one_active_per_workspace" ON "import_batches"("workspace_id")
  WHERE "status" IN ('QUEUED', 'PROCESSING');

-- DISC-04 AC2: an import cannot be queued or run without the lawful-basis attestation.
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_attested_chk" CHECK (
  "status" NOT IN ('QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED')
  OR ("lawful_basis" IS NOT NULL AND "source_description" IS NOT NULL
      AND "attested_by_user_id" IS NOT NULL AND "attested_at" IS NOT NULL)
);

-- Counters can never be negative.
ALTER TABLE "import_batches" ADD CONSTRAINT "import_batches_counters_chk" CHECK (
  "row_count" >= 0 AND "rows_processed" >= 0 AND "rows_imported" >= 0 AND "rows_updated" >= 0
  AND "rows_skipped" >= 0 AND "rows_failed" >= 0 AND "rows_duplicate" >= 0
  AND "rows_suppressed" >= 0 AND "recoveries" >= 0
);
