import { Injectable } from '@nestjs/common';
import type { PlanLimitKey } from '@lga/contracts';
import { PrismaService } from '../../database/prisma.service.js';
import { createTenantClient } from '../../tenancy/tenant-client.js';
import type { PlanUsage } from '../billing/index.js';
import { CAMPAIGN_SLOT_WHERE } from '../campaigns/index.js';

/** What a workspace uses of each plan limit, counted the way each limit is enforced (BIL-02). */
@Injectable()
export class PlanUsageCounter implements PlanUsage {
  constructor(private readonly prisma: PrismaService) {}

  async count(workspaceId: string): Promise<Record<PlanLimitKey, number>> {
    const db = createTenantClient(this.prisma, workspaceId);
    const [members, invitations, mailboxes, businessProfiles, contactsStored, activeCampaigns] =
      await Promise.all([
        db.workspaceMember.count(),
        db.invitation.count({
          where: { acceptedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
        }),
        db.inboxConnection.count({
          where: { deletedAt: null, status: { not: 'DISCONNECTED' } },
        }),
        db.businessProfile.count({ where: { deletedAt: null, archivedAt: null } }),
        db.contact.count({ where: { deletedAt: null } }),
        db.campaign.count({ where: CAMPAIGN_SLOT_WHERE }),
      ]);
    return {
      seats: members + invitations,
      mailboxes,
      businessProfiles,
      contactsStored,
      activeCampaigns,
    };
  }
}
