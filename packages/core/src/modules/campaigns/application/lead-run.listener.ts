import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import {
  DISCOVERY_FINISHED,
  type DiscoveryFinishedEvent,
} from '../../../platform/events/domain-events.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import { LeadRunJobs } from '../infrastructure/lead-run-jobs.js';

/**
 * A finished discovery run wakes the campaign lead run waiting on it (CAM-13, CAM-14,
 * ADR-0064). Errors are logged: the `campaign-lead-runs` reconciler is the backstop.
 */
@Injectable()
export class LeadRunListener {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: LeadRunJobs,
    @InjectPinoLogger(LeadRunListener.name) private readonly logger: PinoLogger,
  ) {}

  @OnEvent(DISCOVERY_FINISHED, { async: true, promisify: true, suppressErrors: true })
  async onDiscoveryFinished(event: DiscoveryFinishedEvent): Promise<void> {
    try {
      const db = createTenantClient(this.prisma, event.workspaceId);
      const runs = await db.campaignLeadRun.findMany({
        where: {
          workspaceId: event.workspaceId,
          discoveryRunId: event.discoveryRunId,
          status: 'FINDING',
        },
        select: { id: true, actorUserId: true },
      });
      for (const run of runs) {
        await this.jobs.enqueue({
          workspaceId: event.workspaceId,
          leadRunId: run.id,
          actorUserId: run.actorUserId,
          requestId: `leadrun-${event.discoveryRunId}`,
          trigger: 'discovery',
        });
      }
    } catch (error) {
      this.logger.warn(
        { err: error, workspaceId: event.workspaceId, discoveryRunId: event.discoveryRunId },
        'Lead run wake-up failed; the reconciler retries',
      );
    }
  }
}
