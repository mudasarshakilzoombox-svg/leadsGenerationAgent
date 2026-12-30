import { Injectable } from '@nestjs/common';
import type { NotificationType } from '@lga/contracts';
import { PrismaService } from '../../../database/prisma.service.js';
import { Notifier } from '../../notifications/index.js';
import type { ReadOnlyReasonKey } from '../domain/index.js';

/** Billing notifications to the Owner (NOT-01, ADR-0069). The occurrence makes each one single. */
@Injectable()
export class BillingNotices {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifier: Notifier,
  ) {}

  async toOwner(
    workspaceId: string,
    type: Extract<NotificationType, `billing.${string}`>,
    occurrence: string,
  ): Promise<void> {
    const owners = await this.prisma.workspaceMember.findMany({
      where: { workspaceId, roleKey: 'OWNER' },
      select: { userId: true },
    });
    await this.notifier.notify({
      workspaceId,
      type,
      userIds: owners.map((o) => o.userId),
      occurrence,
    });
  }

  readOnly(
    workspaceId: string,
    reason: ReadOnlyReasonKey,
    since: Date,
    day: number,
  ): Promise<void> {
    const type = reason === 'TRIAL_ENDED' ? 'billing.trial_ended' : 'billing.plan_ended';
    return this.toOwner(workspaceId, type, `${since.getTime()}-${day}`);
  }

  paymentFailed(workspaceId: string, graceEndsAt: Date): Promise<void> {
    return this.toOwner(workspaceId, 'billing.payment_failed', String(graceEndsAt.getTime()));
  }

  sendingPaused(workspaceId: string, graceEndsAt: Date): Promise<void> {
    return this.toOwner(workspaceId, 'billing.sending_paused', String(graceEndsAt.getTime()));
  }
}
