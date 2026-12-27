import type { Seniority } from '../../../generated/prisma/client.js';
import type { TenantClient } from '../../../tenancy/tenant-client.js';
import { matchPersona, type PersonaRef } from '../domain/index.js';

/**
 * Creating leads for contacts that have none for an ICP (ADR-0049, ADR-0057). Shared by "Add to
 * list" and campaign enrollment; leads belong to prospecting, so other modules call this instead
 * of writing the table. New leads are scored by the caller's LEAD_INPUTS_CHANGED event.
 */
export type LeadCandidate = {
  id: string;
  title: string | null;
  seniority: Seniority;
  department: string | null;
};

/** The ICP's personas when the ICP is ACTIVE (leads are only created for an active ICP). */
export async function activeIcpPersonas(
  tx: TenantClient,
  workspaceId: string,
  icpId: string,
): Promise<PersonaRef[] | null> {
  const icp = await tx.icp.findFirst({
    where: { id: icpId, workspaceId, deletedAt: null, status: 'ACTIVE' },
    select: {
      targetSegments: {
        select: { id: true, titleKeywords: true, seniorities: true, departments: true },
        orderBy: { priority: 'asc' },
      },
    },
  });
  if (!icp) return null;
  return icp.targetSegments.map((s) => ({
    id: s.id,
    titleKeywords: s.titleKeywords,
    seniorities: s.seniorities.filter((x) => x !== 'UNKNOWN'),
    departments: s.departments as PersonaRef['departments'],
  }));
}

/** Creates the missing leads (with their persona segment); returns how many were created. */
export async function createLeadsForIcp(
  tx: TenantClient,
  workspaceId: string,
  icpId: string,
  personas: readonly PersonaRef[],
  contacts: readonly LeadCandidate[],
): Promise<number> {
  if (contacts.length === 0) return 0;
  const created = await tx.lead.createManyAndReturn({
    data: contacts.map((c) => ({
      workspaceId,
      contactId: c.id,
      icpId,
      segmentId: matchPersona(
        {
          title: c.title,
          seniority: c.seniority === 'UNKNOWN' ? null : c.seniority,
          department: c.department as Parameters<typeof matchPersona>[0]['department'],
        },
        [...personas],
      ),
    })),
    skipDuplicates: true,
    select: { id: true },
  });
  return created.length;
}
