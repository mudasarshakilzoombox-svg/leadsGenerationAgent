import { Injectable } from '@nestjs/common';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import type { RequestMeta } from '../../audit/index.js';
import { MailboxCredentials } from '../../integrations/index.js';
import { MailboxStatusWriter } from './mailbox-status.js';

/**
 * Mailboxes of a member who leaves or is removed (PRD WS-04, ADR-0053, ADR-0054): each is paused
 * through the status machine (audited; "Reconnect needed" ones keep their status), then it and
 * its credentials pass to the workspace Owner. Runs inside the caller's transaction, so the
 * membership and the mailboxes change together.
 */
@Injectable()
export class MailboxOwnership {
  constructor(
    private readonly status: MailboxStatusWriter,
    private readonly credentials: MailboxCredentials,
  ) {}

  async memberRemoved(
    tx: TenantTx,
    input: {
      workspaceId: string;
      removedUserId: string;
      newOwnerUserId: string | null;
      actorUserId: string;
      meta: RequestMeta;
    },
  ): Promise<number> {
    const rows = await tx.inboxConnection.findMany({
      where: { workspaceId: input.workspaceId, ownerUserId: input.removedUserId, deletedAt: null },
      select: {
        id: true,
        workspaceId: true,
        ownerUserId: true,
        providerConnectionId: true,
        status: true,
        statusReason: true,
        health: true,
      },
    });
    if (rows.length === 0) return 0;
    for (const row of rows) {
      await this.status.apply(
        tx,
        row,
        { type: 'OWNER_REMOVED' },
        { actorUserId: input.actorUserId, meta: input.meta },
      );
    }
    const ids = rows.map((r) => r.id);
    await tx.inboxConnection.updateMany({
      where: { id: { in: ids }, workspaceId: input.workspaceId },
      data: { ownerUserId: input.newOwnerUserId },
    });
    if (input.newOwnerUserId) {
      await this.credentials.reassign(
        tx,
        input.workspaceId,
        rows.map((r) => r.providerConnectionId).filter((id): id is string => !!id),
        input.newOwnerUserId,
      );
    }
    return rows.length;
  }
}
