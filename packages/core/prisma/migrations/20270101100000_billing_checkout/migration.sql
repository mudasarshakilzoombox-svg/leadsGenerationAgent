-- Billing: checkout, webhooks, renewals, packs, grace and cancellation (PRD BIL-01 to BIL-06,
-- ADR-0069). Additive only (expand).
-- CreateEnum
CREATE TYPE "read_only_reason" AS ENUM ('TRIAL_ENDED', 'CANCELED');

-- CreateEnum
CREATE TYPE "billing_checkout_kind" AS ENUM ('SUBSCRIPTION', 'PACK');

-- CreateEnum
CREATE TYPE "billing_checkout_status" AS ENUM ('OPEN', 'PROCESSING', 'COMPLETED', 'EXPIRED', 'FAILED');

-- AlterTable
ALTER TABLE "subscriptions" ADD COLUMN     "credit_anchor" TIMESTAMPTZ(3),
ADD COLUMN     "credit_invoice_ref" TEXT,
ADD COLUMN     "external_schedule_id" TEXT,
ADD COLUMN     "last_synced_at" TIMESTAMPTZ(3),
ADD COLUMN     "pending_change_at" TIMESTAMPTZ(3),
ADD COLUMN     "pending_extra_mailboxes" INTEGER,
ADD COLUMN     "pending_extra_seats" INTEGER,
ADD COLUMN     "pending_interval" "billing_interval",
ADD COLUMN     "pending_plan_key" TEXT,
ADD COLUMN     "price_map_version" INTEGER,
ADD COLUMN     "stopped_for_deletion" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "workspaces" ADD COLUMN     "read_only_reason" "read_only_reason",
ADD COLUMN     "read_only_since" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "billing_checkouts" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "provider" "payment_provider" NOT NULL,
    "kind" "billing_checkout_kind" NOT NULL,
    "status" "billing_checkout_status" NOT NULL DEFAULT 'OPEN',
    "plan_key" TEXT,
    "billing_interval" "billing_interval",
    "extra_seats" INTEGER NOT NULL DEFAULT 0,
    "extra_mailboxes" INTEGER NOT NULL DEFAULT 0,
    "pack_key" TEXT,
    "price_map_version" INTEGER NOT NULL,
    "external_session_id" TEXT,
    "external_subscription_id" TEXT,
    "external_payment_ref" TEXT,
    "created_by_user_id" UUID,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "completed_at" TIMESTAMPTZ(3),
    "refunded_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_checkouts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_archives" (
    "id" UUID NOT NULL,
    "former_workspace_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "source_id" UUID NOT NULL,
    "data" JSONB NOT NULL,
    "archived_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "retain_until" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "billing_archives_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "billing_checkouts_provider_external_payment_ref_idx" ON "billing_checkouts"("provider", "external_payment_ref");

-- CreateIndex
CREATE INDEX "billing_checkouts_workspace_id_created_at_idx" ON "billing_checkouts"("workspace_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "billing_checkouts_workspace_id_id_key" ON "billing_checkouts"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_checkouts_provider_external_session_id_key" ON "billing_checkouts"("provider", "external_session_id");

-- CreateIndex
CREATE INDEX "billing_archives_retain_until_idx" ON "billing_archives"("retain_until");

-- CreateIndex
CREATE UNIQUE INDEX "billing_archives_former_workspace_id_kind_source_id_key" ON "billing_archives"("former_workspace_id", "kind", "source_id");

-- CreateIndex
CREATE INDEX "workspaces_trial_due_idx" ON "workspaces"("trial_ends_at") WHERE (status = 'TRIALING');

-- AddForeignKey
ALTER TABLE "billing_checkouts" ADD CONSTRAINT "billing_checkouts_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- billing_archives are financial facts: the app role may add them and delete them after 7 years,
-- never change them (same role discovery as in core_schema).
DO $$
DECLARE
  grantee_role oid;
BEGIN
  FOR grantee_role IN
    SELECT DISTINCT acl.grantee
    FROM pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) AS acl
    WHERE c.oid = 'public.billing_archives'::regclass
      AND acl.privilege_type = 'UPDATE' AND acl.grantee <> c.relowner AND acl.grantee <> 0
  LOOP
    EXECUTE format('REVOKE UPDATE ON TABLE public.billing_archives FROM %s', grantee_role::regrole);
  END LOOP;
END
$$;

ALTER TABLE "billing_checkouts" ADD CONSTRAINT "billing_checkouts_kind_chk" CHECK (
  ("kind" = 'SUBSCRIPTION' AND "plan_key" IS NOT NULL AND "billing_interval" IS NOT NULL AND "pack_key" IS NULL)
  OR ("kind" = 'PACK' AND "pack_key" IS NOT NULL AND "plan_key" IS NULL)
);
ALTER TABLE "billing_checkouts" ADD CONSTRAINT "billing_checkouts_add_ons_chk"
  CHECK ("extra_seats" >= 0 AND "extra_mailboxes" >= 0);
