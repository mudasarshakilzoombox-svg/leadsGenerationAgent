-- Compliance part 2 (PRD SND-05 to SND-07, SA-02, SA-03, ADR-0062). Additive only (expand).

-- CreateEnum
CREATE TYPE "kill_switch_scope" AS ENUM ('SENDING_GLOBAL', 'SENDING_WORKSPACE', 'SENDING_MAILBOX', 'AI_GLOBAL', 'AI_WORKSPACE', 'AI_TASK', 'PROVIDER');

-- CreateTable: Super Admin kill switches. Active while cleared_at IS NULL.
CREATE TABLE "kill_switches" (
    "id" UUID NOT NULL,
    "scope" "kill_switch_scope" NOT NULL,
    "workspace_id" UUID,
    "target" TEXT,
    "reason" TEXT NOT NULL,
    "set_by_user_id" UUID,
    "set_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cleared_at" TIMESTAMPTZ(3),
    "cleared_by_user_id" UUID,

    CONSTRAINT "kill_switches_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "kill_switches_cleared_at_scope_idx" ON "kill_switches"("cleared_at", "scope");

-- One active switch per scope + workspace + target (hand-written: partial and expression-based).
CREATE UNIQUE INDEX "kill_switches_active_key" ON "kill_switches"("scope", COALESCE("workspace_id", '00000000-0000-0000-0000-000000000000'::uuid), COALESCE("target", '')) WHERE "cleared_at" IS NULL;

-- AddForeignKey
ALTER TABLE "kill_switches" ADD CONSTRAINT "kill_switches_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateIndex: a campaign's recent sends for the bounce auto-pause (SND-06 AC2).
CREATE INDEX "messages_outbound_recipient_idx" ON "messages"("recipient_id", "created_at") WHERE direction = 'OUTBOUND';
