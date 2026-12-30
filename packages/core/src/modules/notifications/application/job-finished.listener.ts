import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { PrismaService } from '../../../database/prisma.service.js';
import {
  ANALYSIS_FINISHED,
  type AnalysisFinishedEvent,
  DISCOVERY_FINISHED,
  type DiscoveryFinishedEvent,
  IMPORT_FINISHED,
  type ImportFinishedEvent,
} from '../../../platform/events/domain-events.js';
import { Notifier } from './notifier.js';

const ASYNC = { async: true, promisify: true, suppressErrors: true } as const;

/**
 * "Your long job finished" (NOT-01 AC1), in the app only, to the person who started it. The person
 * comes from the row, since a recovered job may not carry them. At most once: an event lost in a
 * crash is not repeated, the page of the job shows the result anyway.
 */
@Injectable()
export class JobFinishedListener {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifier: Notifier,
  ) {}

  @OnEvent(ANALYSIS_FINISHED, ASYNC)
  async onAnalysis(e: AnalysisFinishedEvent): Promise<void> {
    const row = await this.prisma.websiteAnalysis.findFirst({
      where: { id: e.analysisId, workspaceId: e.workspaceId },
      select: { triggeredByUserId: true, businessProfileId: true },
    });
    if (!row?.triggeredByUserId) return;
    await this.notifier.notify({
      workspaceId: e.workspaceId,
      type: 'analysis.finished',
      userIds: [row.triggeredByUserId],
      refs: { businessProfileId: row.businessProfileId, code: e.status },
      occurrence: e.analysisId,
    });
  }

  @OnEvent(DISCOVERY_FINISHED, ASYNC)
  async onDiscovery(e: DiscoveryFinishedEvent): Promise<void> {
    if (e.status === 'CANCELED') return;
    const where = { workspaceId: e.workspaceId };
    const [run, leadRun] = await Promise.all([
      this.prisma.discoveryRun.findFirst({
        where: { ...where, id: e.discoveryRunId },
        select: { createdByUserId: true },
      }),
      // Quick start and lead refill tell about the whole run themselves.
      this.prisma.campaignLeadRun.findFirst({
        where: { ...where, discoveryRunId: e.discoveryRunId },
        select: { id: true },
      }),
    ]);
    if (!run?.createdByUserId || leadRun) return;
    await this.notifier.notify({
      workspaceId: e.workspaceId,
      type: 'discovery.finished',
      userIds: [run.createdByUserId],
      refs: { discoveryRunId: e.discoveryRunId },
      occurrence: e.discoveryRunId,
    });
  }

  @OnEvent(IMPORT_FINISHED, ASYNC)
  async onImport(e: ImportFinishedEvent): Promise<void> {
    const batch = await this.prisma.importBatch.findFirst({
      where: { id: e.importBatchId, workspaceId: e.workspaceId },
      select: { createdByUserId: true },
    });
    if (!batch?.createdByUserId) return;
    await this.notifier.notify({
      workspaceId: e.workspaceId,
      type: 'import.finished',
      userIds: [batch.createdByUserId],
      refs: { importBatchId: e.importBatchId },
      occurrence: e.importBatchId,
    });
  }
}
