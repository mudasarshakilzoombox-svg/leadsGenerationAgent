import type { TenantClient } from '../../../tenancy/tenant-client.js';

export interface DiscoveryRunReadiness {
  /** Leads the run created (one per new contact and ICP). */
  leads: number;
  /** Their contacts with an email whose verification was requested and has not finished. */
  pendingVerification: number;
  /** Their contacts with an email that was never verified (auto-verify may still pick them up). */
  unverified: number;
  /** Leads still waiting for their score (`score_requested_at` set). */
  pendingScoring: number;
}

/**
 * How far verification and scoring got for the leads one discovery run created (CAM-13,
 * ADR-0064). Read by the campaign lead run before it enrolls; prospecting owns the tables.
 */
export async function discoveryRunReadiness(
  db: Pick<TenantClient, 'lead'>,
  workspaceId: string,
  discoveryRunId: string,
): Promise<DiscoveryRunReadiness> {
  const base = { workspaceId, discoveryRunId, contact: { deletedAt: null } };
  const withEmail = { deletedAt: null, email: { not: null } };
  const [leads, pendingVerification, unverified, pendingScoring] = await Promise.all([
    db.lead.count({ where: base }),
    db.lead.count({
      where: { ...base, contact: { ...withEmail, verificationRequestedAt: { not: null } } },
    }),
    db.lead.count({
      where: {
        ...base,
        contact: { ...withEmail, verificationRequestedAt: null, emailStatus: 'UNVERIFIED' },
      },
    }),
    db.lead.count({ where: { ...base, scoreRequestedAt: { not: null } } }),
  ]);
  return { leads, pendingVerification, unverified, pendingScoring };
}
