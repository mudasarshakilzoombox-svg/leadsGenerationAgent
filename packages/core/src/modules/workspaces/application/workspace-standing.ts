import { Injectable } from '@nestjs/common';
import type { SendingStanding } from '@lga/contracts';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';

export interface StandingChange {
  workspaceId: string;
  standing: SendingStanding;
  /** Shown to the Owner; no personal data. */
  reason: string;
  /** The Super Admin, or null for the automatic flag. */
  actorUserId: string | null;
}

/**
 * Writes a workspace's sending standing (SA-02, ADR-0062). The workspaces module owns the
 * `workspaces` row; the admin module calls this and handles the effects (pausing campaigns,
 * emails). `onlyFrom` makes the automatic flag a no-op when someone changed the standing since.
 */
@Injectable()
export class WorkspaceStandingWriter {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async set(
    change: StandingChange,
    meta: RequestMeta,
    options: { onlyFrom?: SendingStanding } = {},
  ): Promise<{ previous: SendingStanding; changed: boolean }> {
    return this.prisma.$transaction(async (tx) => {
      const ws = await tx.workspace.findFirst({
        where: { id: change.workspaceId, deletedAt: null },
        select: { sendingStanding: true, standingReason: true },
      });
      if (!ws) throw new DomainError('NOT_FOUND', 'Workspace not found.');
      const previous = ws.sendingStanding;
      if (options.onlyFrom && previous !== options.onlyFrom) return { previous, changed: false };
      if (previous === change.standing && ws.standingReason === change.reason) {
        return { previous, changed: false };
      }
      // ownership-exempt: workspaces owns the workspaces row (this module)
      await tx.workspace.update({
        where: { id: change.workspaceId },
        data: { sendingStanding: change.standing, standingReason: change.reason },
      });
      await this.audit.record(
        {
          action: 'workspace.standing_changed',
          workspaceId: change.workspaceId,
          actorType: change.actorUserId ? 'USER' : 'SYSTEM',
          actorUserId: change.actorUserId,
          targetType: 'workspace',
          targetId: change.workspaceId,
          metadata: { from: previous, to: change.standing },
        },
        meta,
        tx,
      );
      return { previous, changed: true };
    });
  }
}
