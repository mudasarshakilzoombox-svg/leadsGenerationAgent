-- P6.2 (ADR-0072): celebration cards for the first launch and the first meeting (PRD §9.2).
-- Additive only (expand). New enum values cannot be used in the transaction that adds them, so
-- the rows follow in the next migration.
ALTER TYPE "milestone_key" ADD VALUE IF NOT EXISTS 'FIRST_CAMPAIGN_LAUNCHED';
ALTER TYPE "milestone_key" ADD VALUE IF NOT EXISTS 'FIRST_MEETING_BOOKED';
