import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { createTenantClient, type TenantClient } from '../../../tenancy/tenant-client.js';
import { AuditService } from '../../audit/index.js';
import { pauseCampaignForReason, releaseScheduledSends } from './campaign-guards.js';

/**
 * A suspended workspace stops sending (SA-02, ADR-0062): every Active campaign is paused with
 * WORKSPACE_SUSPENDED and its queued sends are released. Called by the admin module after the
 * standing changes; the scheduler pauses any campaign that becomes Active later. The campaigns
 * resume by themselves when the suspension is lifted (`campaign-auto-pause-resume`).
 */
@Injectable()
export class CampaignSuspension {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @InjectPinoLogger(CampaignSuspension.name) private readonly logger: PinoLogger,
  ) {}

  async pauseActive(workspaceId: string): Promise<number> {
    const db = createTenantClient(this.prisma, workspaceId);
    const active = await db.campaign.findMany({
      where: { workspaceId, status: 'ACTIVE', deletedAt: null },
      select: { id: true },
    });
    let paused = 0;
    for (const c of active) {
      const done = await db.$transaction(async (raw) => {
        const tx = raw as unknown as TenantClient;
        if (!(await pauseCampaignForReason(tx, workspaceId, c.id, 'WORKSPACE_SUSPENDED'))) {
          return false;
        }
        const released = await releaseScheduledSends(tx, workspaceId, c.id);
        await this.audit.record(
          {
            action: 'campaign.auto_paused',
            workspaceId,
            actorUserId: null,
            targetType: 'campaign',
            targetId: c.id,
            metadata: { reason: 'WORKSPACE_SUSPENDED', releasedSends: released },
          },
          {},
          tx,
        );
        return true;
      });
      if (done) paused += 1;
    }
    if (paused) this.logger.info({ workspaceId, paused }, 'campaign.suspension_paused');
    return paused;
  }
}
