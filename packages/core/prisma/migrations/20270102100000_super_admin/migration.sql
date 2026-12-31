-- Super Admin console (PRD SA-01 to SA-06, CMP-06, ADR-0071). Additive only (expand).

-- CreateEnum
CREATE TYPE "mfa_factor_type" AS ENUM ('TOTP');

-- CreateTable: two-step sign-in of Super Admins. The secret is sealed, recovery codes are hashed.
CREATE TABLE "mfa_factors" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "type" "mfa_factor_type" NOT NULL DEFAULT 'TOTP',
    "secret_encrypted" BYTEA NOT NULL,
    "key_version" INTEGER NOT NULL,
    "recovery_codes_hashed" JSONB NOT NULL DEFAULT '[]',
    "last_used_step" BIGINT,
    "confirmed_at" TIMESTAMPTZ(3),
    "last_used_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "mfa_factors_pkey" PRIMARY KEY ("id")
);

-- CreateTable: a Super Admin's time-boxed view of one workspace.
CREATE TABLE "support_sessions" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "admin_user_id" UUID NOT NULL,
    "admin_session_id" UUID NOT NULL,
    "token_hash" BYTEA NOT NULL,
    "reason" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "write_until" TIMESTAMPTZ(3),
    "ended_at" TIMESTAMPTZ(3),
    "end_reason" TEXT,

    CONSTRAINT "support_sessions_pkey" PRIMARY KEY ("id")
);

-- One confirmed and one pending factor per user; one running support session per Super Admin.
CREATE UNIQUE INDEX "mfa_factors_confirmed_key" ON "mfa_factors"("user_id", "type") WHERE (confirmed_at IS NOT NULL);
CREATE UNIQUE INDEX "mfa_factors_pending_key" ON "mfa_factors"("user_id", "type") WHERE (confirmed_at IS NULL);
CREATE UNIQUE INDEX "support_sessions_running_key" ON "support_sessions"("admin_user_id") WHERE (ended_at IS NULL);

-- CreateIndex
CREATE UNIQUE INDEX "support_sessions_token_hash_key" ON "support_sessions"("token_hash");
CREATE UNIQUE INDEX "support_sessions_workspace_id_id_key" ON "support_sessions"("workspace_id", "id");
CREATE INDEX "support_sessions_workspace_id_started_at_idx" ON "support_sessions"("workspace_id", "started_at" DESC);

-- AddForeignKey
ALTER TABLE "mfa_factors" ADD CONSTRAINT "mfa_factors_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "support_sessions" ADD CONSTRAINT "support_sessions_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "support_sessions" ADD CONSTRAINT "support_sessions_admin_user_id_fkey" FOREIGN KEY ("admin_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AlterTable: why Support removed credits, shown to the customer (SA-04).
ALTER TABLE "usage_ledger" ADD COLUMN "note" TEXT;
