-- Analytics rollups (PRD ANA-01 to ANA-04, ADR-0025, ADR-0068). Additive only (expand).
-- Everything here can be rebuilt from message_events; the first `analytics.rollup` fills it.
-- CreateTable
CREATE TABLE "campaign_daily_stats" (
    "workspace_id" UUID NOT NULL,
    "campaign_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "sent" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "hard_bounced" INTEGER NOT NULL DEFAULT 0,
    "soft_bounced" INTEGER NOT NULL DEFAULT 0,
    "rejected" INTEGER NOT NULL DEFAULT 0,
    "replied" INTEGER NOT NULL DEFAULT 0,
    "positive" INTEGER NOT NULL DEFAULT 0,
    "unsubscribed" INTEGER NOT NULL DEFAULT 0,
    "meetings" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "campaign_daily_stats_pkey" PRIMARY KEY ("workspace_id","campaign_id","date")
);

-- CreateTable
CREATE TABLE "mailbox_daily_stats" (
    "workspace_id" UUID NOT NULL,
    "inbox_connection_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "sent" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "hard_bounced" INTEGER NOT NULL DEFAULT 0,
    "soft_bounced" INTEGER NOT NULL DEFAULT 0,
    "rejected" INTEGER NOT NULL DEFAULT 0,
    "replied" INTEGER NOT NULL DEFAULT 0,
    "positive" INTEGER NOT NULL DEFAULT 0,
    "unsubscribed" INTEGER NOT NULL DEFAULT 0,
    "meetings" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "mailbox_daily_stats_pkey" PRIMARY KEY ("workspace_id","inbox_connection_id","date")
);

-- CreateTable
CREATE TABLE "analytics_rollup_state" (
    "workspace_id" UUID NOT NULL,
    "timezone" TEXT,
    "rolled_through" TIMESTAMPTZ(3),
    "complete_before" DATE,
    "dirty_from" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "analytics_rollup_state_pkey" PRIMARY KEY ("workspace_id")
);

-- CreateIndex
CREATE INDEX "campaign_daily_stats_workspace_id_date_idx" ON "campaign_daily_stats"("workspace_id", "date");

-- CreateIndex
CREATE INDEX "mailbox_daily_stats_workspace_id_date_idx" ON "mailbox_daily_stats"("workspace_id", "date");

-- CreateIndex
CREATE INDEX "message_events_workspace_id_occurred_at_idx" ON "message_events"("workspace_id", "occurred_at");

-- CreateIndex
CREATE INDEX "message_events_workspace_id_created_at_idx" ON "message_events"("workspace_id", "created_at");

-- AddForeignKey
ALTER TABLE "campaign_daily_stats" ADD CONSTRAINT "campaign_daily_stats_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "campaign_daily_stats" ADD CONSTRAINT "campaign_daily_stats_workspace_id_campaign_id_fkey" FOREIGN KEY ("workspace_id", "campaign_id") REFERENCES "campaigns"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mailbox_daily_stats" ADD CONSTRAINT "mailbox_daily_stats_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mailbox_daily_stats" ADD CONSTRAINT "mailbox_daily_stats_workspace_id_inbox_connection_id_fkey" FOREIGN KEY ("workspace_id", "inbox_connection_id") REFERENCES "inbox_connections"("workspace_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "analytics_rollup_state" ADD CONSTRAINT "analytics_rollup_state_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Meetings logged before this migration: give their event the step and mailbox of the last email
-- sent to that person before the meeting was logged, as new events get (11-analytics §3).
UPDATE "message_events" e
SET "step_id" = last."step_id", "inbox_connection_id" = last."inbox_connection_id"
FROM "message_events" m
CROSS JOIN LATERAL (
  SELECT "step_id", "inbox_connection_id" FROM "messages"
  WHERE "workspace_id" = m."workspace_id" AND "recipient_id" = m."recipient_id"
    AND "direction" = 'OUTBOUND' AND "status" = 'SENT' AND "sent_at" <= m."occurred_at"
  ORDER BY "sent_at" DESC LIMIT 1
) last
WHERE e."id" = m."id" AND m."type" = 'MEETING_BOOKED' AND m."recipient_id" IS NOT NULL
  AND m."step_id" IS NULL AND m."inbox_connection_id" IS NULL;
