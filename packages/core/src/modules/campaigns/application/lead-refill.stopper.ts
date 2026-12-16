import { Injectable } from '@nestjs/common';
import type { LeadRefillStopReason } from '@lga/contracts';
import { PrismaService } from '../../../database/prisma.service.js';
import { createTenantClient, type TenantClient } from '../../../tenancy/tenant-client.js';
import { AuditService } from '../../audit/index.js';
import { NotificationDispatcher } from '../../notifications/index.js';
import { stopLeadRefill } from './lead-refill.settings.js';

/**
 * Switches a campaign's lead refill off by itself (CAM-14, ADR-0064): the stop reason is kept on
 * the setting until a person turns refill on again, with an audit row and, unless the lead run's
 * own failure email already says so, an email to whoever turned it on and the workspace Owner.
 */
@Injectable()
export class LeadRefillStopper {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationDispatcher,
  ) {}

  async stop(
    workspaceId: string,
    campaignId: string,
    reason: LeadRefillStopReason,
    options: { requestId: string; leadRunId?: string; notify?: boolean },
  ): Promise<boolean> {
    const db = createTenantClient(this.prisma, workspaceId);
    const stopped = await db.$transaction(async (raw) =>
      stopLeadRefill(raw as unknown as TenantClient, workspaceId, campaignId, reason),
    );
    if (!stopped) return false;
    await this.audit.record(
      {
        action: 'campaign.lead_refill_stopped',
        workspaceId,
        actorType: 'SYSTEM',
        targetType: 'campaign',
        targetId: campaignId,
        metadata: { reason, ...(options.leadRunId ? { leadRunId: options.leadRunId } : {}) },
      },
      { requestId: options.requestId },
      db,
    );
    if (options.notify === false) return true;
    const campaign = await db.campaign.findFirst({
      where: { id: campaignId, workspaceId },
      select: { settings: true },
    });
    const enabledBy = (campaign?.settings as { leadRefill?: { enabledByUserId?: unknown } } | null)
      ?.leadRefill?.enabledByUserId;
    const owner = await this.prisma.workspaceMember.findFirst({
      where: { workspaceId, roleKey: 'OWNER' },
      select: { userId: true },
    });
    const to = new Set<string>();
    if (typeof enabledBy === 'string') to.add(enabledBy);
    if (owner) to.add(owner.userId);
    for (const id of to) {
      await this.notifications.email(
        'campaign.lead_refill_stopped',
        { type: 'user', id },
        { workspaceId, requestId: options.requestId, campaignId },
      );
    }
    return true;
  }
}
