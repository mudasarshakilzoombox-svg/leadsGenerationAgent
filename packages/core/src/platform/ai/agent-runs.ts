import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';

/**
 * `agent_runs` (05-ai-orchestration §3, owned by platform/ai): one row per multi-step agent run,
 * with the status of each step (for progress and resume) and the total AI cost of its calls.
 * The entity the agent works on (e.g. a website analysis) keeps the domain status.
 */

export const AGENT_STEP_STATUSES = [
  'PENDING',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'SKIPPED',
] as const;
export type AgentStepStatus = (typeof AGENT_STEP_STATUSES)[number];

export interface AgentStep {
  key: string;
  status: AgentStepStatus;
  startedAt: string | null;
  finishedAt: string | null;
  errorCode: string | null;
}

export const AGENT_DEFINITIONS = {
  WEBSITE_ANALYST: ['crawl', 'clean', 'extract', 'persist'],
  ICP_STRATEGIST: ['assemble', 'generate', 'map-filters', 'persist'],
} as const;
export type AgentType = keyof typeof AGENT_DEFINITIONS;

/** Structural, so a transaction and a tenant-scoped transaction both fit (like AuditClient). */
interface AgentRunWriter {
  agentRun: {
    create(args: {
      data: Prisma.AgentRunUncheckedCreateInput;
      select: { id: true };
    }): Promise<{ id: string }>;
  };
}

@Injectable()
export class AgentRunRecorder {
  constructor(private readonly prisma: PrismaService) {}

  /** Create the run inside the caller's transaction (with the entity it tracks). */
  async create(
    tx: AgentRunWriter,
    input: {
      workspaceId: string;
      agentType: AgentType;
      entity: { type: string; id: string };
      createdByUserId: string | null;
      /** Steps that will not run (e.g. crawl and clean for pasted text). */
      skip?: readonly string[];
    },
  ): Promise<string> {
    const steps: AgentStep[] = AGENT_DEFINITIONS[input.agentType].map((key) => ({
      key,
      status: input.skip?.includes(key) ? 'SKIPPED' : 'PENDING',
      startedAt: null,
      finishedAt: null,
      errorCode: null,
    }));
    const row = await tx.agentRun.create({
      data: {
        workspaceId: input.workspaceId,
        agentType: input.agentType,
        entityType: input.entity.type,
        entityId: input.entity.id,
        steps: steps as unknown as Prisma.InputJsonValue,
        createdByUserId: input.createdByUserId,
      },
      select: { id: true },
    });
    return row.id;
  }

  /** Mark one step. System context with an explicit workspace id (from the job envelope). */
  async step(
    workspaceId: string,
    agentRunId: string,
    key: string,
    status: AgentStepStatus,
    errorCode: string | null = null,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const run = await tx.agentRun.findFirst({
        where: { id: agentRunId, workspaceId },
        select: { steps: true, startedAt: true },
      });
      if (!run) return;
      const now = new Date().toISOString();
      const steps = (run.steps as unknown as AgentStep[]).map((s) =>
        s.key !== key
          ? s
          : {
              ...s,
              status,
              startedAt: status === 'RUNNING' ? now : (s.startedAt ?? now),
              finishedAt: status === 'RUNNING' || status === 'PENDING' ? null : now,
              errorCode,
            },
      );
      await tx.agentRun.updateMany({
        where: { id: agentRunId, workspaceId },
        data: {
          steps: steps as unknown as Prisma.InputJsonValue,
          status: 'RUNNING',
          ...(run.startedAt ? {} : { startedAt: new Date() }),
        },
      });
    });
  }

  /** Close the run and total the cost of its AI calls. */
  async finish(
    workspaceId: string,
    agentRunId: string,
    status: 'SUCCEEDED' | 'FAILED' | 'CANCELED',
  ): Promise<void> {
    const cost = await this.prisma.aiRun.aggregate({
      where: { agentRunId, workspaceId },
      _sum: { costMicros: true },
    });
    await this.prisma.agentRun.updateMany({
      where: { id: agentRunId, workspaceId },
      data: { status, finishedAt: new Date(), totalCostMicros: cost._sum.costMicros ?? 0n },
    });
  }
}
