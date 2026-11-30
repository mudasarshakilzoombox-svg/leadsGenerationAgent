-- P1.4 follow-up (ADR-0043): tenant-to-tenant composite keys must reference (workspace_id, id)
-- (ADR-0033 invariant). user_milestones references users(id) instead of workspace_members.
-- The table is new and unreleased; no data changes.
-- DropForeignKey
ALTER TABLE "user_milestones" DROP CONSTRAINT "user_milestones_workspace_id_user_id_fkey";
-- AddForeignKey
ALTER TABLE "user_milestones" ADD CONSTRAINT "user_milestones_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
