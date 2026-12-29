import { Injectable } from '@nestjs/common';
import type { TenantTx } from '../../../tenancy/tenant-client.js';

/** A member who left has no notifications in the workspace any more (WS-04, ADR-0067). */
@Injectable()
export class MemberNotifications {
  async memberRemoved(
    tx: TenantTx,
    s: { workspaceId: string; removedUserId: string },
  ): Promise<void> {
    await tx.notification.deleteMany({
      where: { workspaceId: s.workspaceId, userId: s.removedUserId },
    });
  }
}
