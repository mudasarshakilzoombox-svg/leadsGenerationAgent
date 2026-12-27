import { Injectable } from '@nestjs/common';
import type { SendingStanding } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import type { RequestMeta } from '../../audit/index.js';
import { CampaignSuspension } from '../../campaigns/index.js';
import { NotificationDispatcher } from '../../notifications/index.js';
import { WorkspaceStandingWriter } from '../../workspaces/index.js';

export interface StandingResult {
  previous: SendingStanding;
  standing: SendingStanding;
  changed: boolean;
  campaignsPaused: number;
}

/**
 * Changes a workspace's sending standing and applies its effects (SA-02, ADR-0062): the Owner is
 * emailed with the reason, and a suspension pauses every Active campaign (they resume by
 * themselves when it is lifted). RESTRICTED blocks launch and resume and halves mailbox caps
 * where they are read; WARNING is a banner. Used by the CLI, the admin API and the auto-flag.
 */
@Injectable()
export class StandingAdmin {
  constructor(
    private readonly prisma: PrismaService,
    private readonly writer: WorkspaceStandingWriter,
    private readonly suspension: CampaignSuspension,
    private readonly notifications: NotificationDispatcher,
    @InjectPinoLogger(StandingAdmin.name) private readonly logger: PinoLogger,
  ) {}

  async set(
    input: {
      workspaceId: string;
      standing: SendingStanding;
      reason: string;
      actorUserId: string | null;
    },
    meta: RequestMeta,
    options: { onlyFrom?: SendingStanding } = {},
  ): Promise<StandingResult> {
    const reason = input.reason.trim();
    if (reason.length < 3 || reason.length > 500) {
      throw new DomainError('VALIDATION_FAILED', 'Give a reason (3 to 500 characters).');
    }
    const { previous, changed } = await this.writer.set({ ...input, reason }, meta, options);
    let campaignsPaused = 0;
    // Re-run on a repeat SUSPENDED too: it pauses anything started since.
    if (input.standing === 'SUSPENDED' && (changed || previous === 'SUSPENDED')) {
      campaignsPaused = await this.suspension.pauseActive(input.workspaceId);
    }
    if (changed) {
      const owners = await this.prisma.workspaceMember.findMany({
        where: { workspaceId: input.workspaceId, roleKey: 'OWNER', user: { deletedAt: null } },
        select: { userId: true },
      });
      for (const o of owners) {
        await this.notifications.email(
          'workspace.standing_changed',
          { type: 'user', id: o.userId },
          {
            workspaceId: input.workspaceId,
            actorUserId: input.actorUserId,
            requestId: meta.requestId,
          },
        );
      }
      this.logger.info(
        { workspaceId: input.workspaceId, from: previous, to: input.standing },
        'workspace.standing_changed',
      );
    }
    return { previous, standing: changed ? input.standing : previous, changed, campaignsPaused };
  }
}
