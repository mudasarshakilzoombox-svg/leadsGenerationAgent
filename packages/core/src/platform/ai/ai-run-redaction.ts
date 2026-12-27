import { Prisma } from '../../generated/prisma/client.js';
import type { TenantTx } from '../../tenancy/tenant-client.js';

/**
 * Clears the stored request and response of AI runs about records being erased (ADR-0059): a
 * draft run's response holds the email written to the person. Runs are matched by id (e.g.
 * `message_drafts.ai_run_id`) or by the entity they were about. Metering (tokens, cost) stays.
 * The 30-day `ai-run-payload-purge` clears every other run.
 */
export async function clearAiRunPayloads(
  tx: TenantTx,
  workspaceId: string,
  match: { runIds: readonly string[]; entityType: string; entityIds: readonly string[] },
): Promise<number> {
  const or: Prisma.AiRunWhereInput[] = [
    ...(match.runIds.length ? [{ id: { in: [...match.runIds] } }] : []),
    ...(match.entityIds.length
      ? [{ entityType: match.entityType, entityId: { in: [...match.entityIds] } }]
      : []),
  ];
  if (!or.length) return 0;
  const { count } = await tx.aiRun.updateMany({
    where: {
      workspaceId,
      OR: or,
      AND: [
        {
          OR: [
            { requestPayload: { not: Prisma.DbNull } },
            { responsePayload: { not: Prisma.DbNull } },
          ],
        },
      ],
    },
    data: { requestPayload: Prisma.DbNull, responsePayload: Prisma.DbNull },
  });
  return count;
}
