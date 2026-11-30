import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { type IcpGeneration, type IcpHints, IcpHintsSchema } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import { AgentRunRecorder } from '../../../platform/ai/agent-runs.js';
import {
  BUSINESS_PROFILE_CONFIRMED,
  type BusinessProfileConfirmedEvent,
} from '../../../platform/events/domain-events.js';
import { checkUserInstructions } from '../../../platform/ai/checks/checks.js';
import { CREDIT_COSTS_MILLI } from '../../../platform/billing/plans.js';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import { createTenantClient, type TenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { CreditsService } from '../../billing/index.js';
import { generationIsFree } from '../domain/index.js';
import { IcpJobs } from '../infrastructure/icp-jobs.js';
import { IcpQueries } from './icp.queries.js';

const GENERATE_LIMIT = { scope: 'ws:icp-generate', limit: 20, windowSeconds: 60 * 60 } as const;

interface Requester {
  workspaceId: string;
  userId: string | null;
  db: TenantClient;
}

/**
 * Requests ICP generations (PRD ICP-01): automatically after the profile is confirmed, or with
 * hints from "Generate ICPs". The first 3 completed generations per profile are free (PRD
 * §8.4); later ones reserve 5 credits through the billing stub. The AI work runs in the worker
 * (`IcpGenerationRunner`); the job carries ids only and is enqueued after commit.
 */
@Injectable()
export class IcpGenerationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly credits: CreditsService,
    private readonly limiter: RateLimiter,
    private readonly agentRuns: AgentRunRecorder,
    private readonly jobs: IcpJobs,
    private readonly queries: IcpQueries,
    @InjectPinoLogger(IcpGenerationService.name) private readonly logger: PinoLogger,
  ) {}

  async request(
    access: WorkspaceAccess,
    profileId: string,
    hintsInput: unknown,
    meta: RequestMeta,
  ): Promise<IcpGeneration> {
    const hints = IcpHintsSchema.parse(hintsInput ?? {});
    const policy = checkUserInstructions(hints.notes);
    if (policy.outcome === 'BLOCK')
      throw new DomainError(
        'UNPROCESSABLE',
        'Rephrase the notes: they ask for something we cannot help with.',
        {
          errors: [
            {
              pointer: '/hints/notes',
              code: 'policy',
              message: 'Not allowed by the acceptable use policy.',
            },
          ],
        },
      );
    await this.limiter.consume(
      GENERATE_LIMIT,
      access.workspaceId,
      'Too many ICP generations recently. Try again later.',
    );
    const id = await this.create(
      { workspaceId: access.workspaceId, userId: access.userId, db: access.db },
      profileId,
      hints,
      'MANUAL',
      meta,
    );
    return this.queries.generation(access, id);
  }

  /** ICP-01 AC1: proposals right after confirmation, unless the profile already has ICPs. */
  @OnEvent(BUSINESS_PROFILE_CONFIRMED, { async: true, promisify: true, suppressErrors: true })
  async onProfileConfirmed(event: BusinessProfileConfirmedEvent): Promise<void> {
    const db = createTenantClient(this.prisma, event.workspaceId);
    const existing = await db.icp.count({
      where: { businessProfileId: event.businessProfileId, deletedAt: null },
    });
    const running = await db.icpGeneration.count({
      where: { businessProfileId: event.businessProfileId, status: { in: ['QUEUED', 'RUNNING'] } },
    });
    if (existing || running) return;
    try {
      await this.create(
        { workspaceId: event.workspaceId, userId: event.actorUserId, db },
        event.businessProfileId,
        IcpHintsSchema.parse({}),
        'AUTO',
        { requestId: event.requestId },
      );
    } catch (error) {
      // Never fail the confirmation: the user can still press "Generate ICPs".
      this.logger.warn(
        { err: error, workspaceId: event.workspaceId, businessProfileId: event.businessProfileId },
        'Automatic ICP generation was not started',
      );
    }
  }

  private async create(
    who: Requester,
    profileId: string,
    hints: IcpHints,
    trigger: 'AUTO' | 'MANUAL',
    meta: RequestMeta,
  ): Promise<string> {
    let reservation: { id: string } | null = null;
    const id = await who.db
      .$transaction(async (tx) => {
        const profile = await tx.businessProfile.findFirst({
          where: { id: profileId, workspaceId: who.workspaceId, deletedAt: null },
          select: { id: true, status: true, archivedAt: true },
        });
        if (!profile) throw new DomainError('NOT_FOUND', 'Business profile not found.');
        if (profile.archivedAt)
          throw new DomainError(
            'CONFLICT',
            'This business is archived. Unarchive it to generate ICPs.',
          );
        if (profile.status !== 'READY')
          throw new DomainError(
            'ILLEGAL_STATE_TRANSITION',
            'Confirm the business profile ("Looks right") before generating ICPs.',
          );
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`icp-generation:${profileId}`}, 0))`;
        const running = await tx.icpGeneration.count({
          where: { businessProfileId: profileId, status: { in: ['QUEUED', 'RUNNING'] } },
        });
        if (running)
          throw new DomainError('CONFLICT', 'ICPs are already being generated for this business.');
        const completed = await tx.icpGeneration.count({
          where: { businessProfileId: profileId, status: 'COMPLETED' },
        });
        const creditsMilli = generationIsFree(completed) ? 0 : CREDIT_COSTS_MILLI.ICP_GENERATION;

        const generation = await tx.icpGeneration.create({
          data: {
            workspaceId: who.workspaceId,
            businessProfileId: profileId,
            trigger,
            hints,
            creditsMilli,
            triggeredByUserId: who.userId,
          },
          select: { id: true },
        });
        const agentRunId = await this.agentRuns.create(tx, {
          workspaceId: who.workspaceId,
          agentType: 'ICP_STRATEGIST',
          entity: { type: 'icp_generation', id: generation.id },
          createdByUserId: who.userId,
        });
        await tx.icpGeneration.update({
          where: { id: generation.id, workspaceId: who.workspaceId },
          data: { agentRunId },
        });
        if (creditsMilli > 0) {
          reservation = await this.credits.reserve({
            workspaceId: who.workspaceId,
            action: 'ICP_GENERATION',
            millicredits: creditsMilli,
            idempotencyKey: `icp-generation_${generation.id}`,
          });
          if (!reservation)
            throw new DomainError(
              'CREDITS_INSUFFICIENT',
              'Generating more ICPs uses 5 credits. Buying credits arrives with billing (Phase 2).',
              { extensions: { required: creditsMilli / 1000 } },
            );
          await tx.icpGeneration.update({
            where: { id: generation.id, workspaceId: who.workspaceId },
            data: { creditReservationId: reservation.id },
          });
        }
        await this.audit.record(
          {
            action: 'icp.generation_requested',
            workspaceId: who.workspaceId,
            actorUserId: who.userId,
            ...(who.userId ? {} : { actorType: 'SYSTEM' as const }),
            targetType: 'icp_generation',
            targetId: generation.id,
            metadata: { businessProfileId: profileId, trigger, credits: creditsMilli / 1000 },
          },
          meta,
          tx,
        );
        return generation.id;
      })
      .catch(async (error: unknown) => {
        const held = reservation;
        if (held) await this.credits.release(held.id);
        throw error;
      });

    await this.jobs.enqueue({
      workspaceId: who.workspaceId,
      generationId: id,
      actorUserId: who.userId,
      requestId: meta.requestId ?? 'api',
    });
    return id;
  }
}
