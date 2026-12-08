import type { PrismaService } from '../../../database/prisma.service.js';

/**
 * Display names of users referenced by tenant rows (approvers, editors). `users` is not
 * tenant-scoped, so they are read by id only, and only ids taken from the workspace's own rows.
 */
export async function userNames(
  prisma: PrismaService,
  ids: readonly (string | null | undefined)[],
): Promise<Map<string, string | null>> {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (wanted.length === 0) return new Map();
  const rows = await prisma.user.findMany({
    where: { id: { in: wanted } },
    select: { id: true, name: true },
  });
  return new Map(rows.map((r) => [r.id, r.name]));
}

export function personOf(
  names: Map<string, string | null>,
  id: string | null | undefined,
): { id: string; name: string | null } | null {
  return id ? { id, name: names.get(id) ?? null } : null;
}
