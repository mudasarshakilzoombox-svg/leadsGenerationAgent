import { Inject, Injectable } from '@nestjs/common';
import {
  BYOK_PROVIDER_KEYS,
  type CreateDiscoveryRunRequest,
  DISCOVERY_MAX_COMPANIES,
  type DiscoveryRun,
  type SearchPlan,
  type StartDiscoveryRunRequest,
  StartDiscoveryRunRequestSchema,
  type UpdateDiscoveryRunRequest,
} from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { DomainError } from '../../../errors/domain-error.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { PlanLimitPolicy } from '../../billing/index.js';
import { IcpQueries } from '../../icp/index.js';
import {
  isProviderAvailable,
  ProviderCaller,
  ProviderError,
  providerDefinition,
} from '../../integrations/index.js';
import {
  buildEstimate,
  canCancelDiscovery,
  canStartDiscovery,
  isDiscoveryEditable,
  planFromIcp,
  selectPersonas,
} from '../domain/index.js';
import { DiscoveryJobs } from '../infrastructure/discovery-jobs.js';
import { estimateOf } from './discovery-mapper.js';
import { DiscoveryQueries } from './discovery.queries.js';
import { providerFailureMessage } from './provider-messages.js';

/** Plans and estimates call the provider (free calls, but rate-limited on their side). */
const PLAN_LIMIT = { scope: 'ws:discovery-plan', limit: 60, windowSeconds: 60 * 60 } as const;
const START_LIMIT = { scope: 'ws:discovery-start', limit: 20, windowSeconds: 60 * 60 } as const;

interface DataConnection {
  id: string;
  provider: string;
}

/**
 * Prospect discovery, API side (PRD DISC-02, DISC-03, ADR-0047): build a search plan from an
 * ACTIVE ICP, estimate it with the provider's free search, let the user edit and re-estimate,
 * then start it (confirmation above the threshold, stored-contact limit pre-check) and cancel it.
 * The import itself runs in the worker (`DiscoveryRunner`); the job carries ids only and is
 * enqueued after commit. Discovery spends 0 platform credits (PRD §8.4).
 */
@Injectable()
export class DiscoveryService {
  constructor(
    private readonly caller: ProviderCaller,
    private readonly icps: IcpQueries,
    private readonly limits: PlanLimitPolicy,
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
    private readonly jobs: DiscoveryJobs,
    private readonly queries: DiscoveryQueries,
    @Inject(APP_CONFIG) private readonly env: Pick<BaseServerEnv, 'INTEGRATIONS_MODE'>,
    @InjectPinoLogger(DiscoveryService.name) private readonly logger: PinoLogger,
  ) {}

  async create(
    access: WorkspaceAccess,
    body: CreateDiscoveryRunRequest,
    meta: RequestMeta,
  ): Promise<DiscoveryRun> {
    const icp = await this.icps.detail(access, body.icpId);
    if (icp.status !== 'ACTIVE') {
      throw new DomainError(
        'ILLEGAL_STATE_TRANSITION',
        'Activate this ICP before running discovery.',
        { extensions: { reason: 'ICP_NOT_ACTIVE' } },
      );
    }
    const personas = selectPersonas(icp.personas, body.personaIds);
    if (body.personaIds?.length && personas.length !== new Set(body.personaIds).size) {
      throw new DomainError('VALIDATION_FAILED', 'Choose personas of this ICP.', {
        errors: [
          { pointer: '/personaIds', code: 'unknown', message: 'Not a persona of this ICP.' },
        ],
      });
    }
    const connection = await this.connection(access);
    await this.limiter.consume(
      PLAN_LIMIT,
      access.workspaceId,
      'Too many discovery searches recently. Try again later.',
    );
    const plan = planFromIcp(icp, body.personaIds);
    const run = await access.db.discoveryRun.create({
      data: {
        workspaceId: access.workspaceId,
        businessProfileId: icp.businessProfileId,
        icpId: icp.id,
        personaIds: personas.map((p) => p.id),
        provider: connection.provider,
        providerConnectionId: connection.id,
        queryPlan: plan,
        createdByUserId: access.userId,
      },
      select: { id: true },
    });
    await this.audit.record(
      {
        action: 'discovery.planned',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'discovery_run',
        targetId: run.id,
        metadata: { icpId: icp.id, personas: personas.length },
      },
      meta,
      access.db,
    );
    await this.estimate(access, run.id, plan, connection);
    return this.queries.get(access, run.id);
  }

  /** Edit the plan before the run starts; the estimate is refreshed. */
  async update(
    access: WorkspaceAccess,
    runId: string,
    body: UpdateDiscoveryRunRequest,
  ): Promise<DiscoveryRun> {
    const run = await this.row(access, runId);
    if (!isDiscoveryEditable(run.status)) {
      throw new DomainError(
        'ILLEGAL_STATE_TRANSITION',
        'This discovery run has started; its plan can no longer change.',
      );
    }
    const connection = await this.connection(access);
    await this.limiter.consume(
      PLAN_LIMIT,
      access.workspaceId,
      'Too many discovery searches recently. Try again later.',
    );
    const updated = await access.db.discoveryRun.updateMany({
      where: {
        id: runId,
        workspaceId: access.workspaceId,
        status: { in: ['PLANNED', 'AWAITING_CONFIRMATION'] },
      },
      data: {
        queryPlan: body.plan,
        providerConnectionId: connection.id,
        rowVersion: { increment: 1 },
      },
    });
    if (updated.count === 0) {
      throw new DomainError('CONFLICT', 'This discovery run changed. Reload and try again.');
    }
    await this.estimate(access, runId, body.plan, connection);
    return this.queries.get(access, runId);
  }

  async start(
    access: WorkspaceAccess,
    runId: string,
    input: StartDiscoveryRunRequest,
    meta: RequestMeta,
  ): Promise<DiscoveryRun> {
    const body = StartDiscoveryRunRequestSchema.parse(input ?? {});
    const run = await this.row(access, runId);
    if (!canStartDiscovery(run.status)) {
      throw new DomainError(
        'ILLEGAL_STATE_TRANSITION',
        run.status === 'PLANNED'
          ? 'This search has no estimate yet. Check the plan and estimate it again.'
          : 'This discovery run has already started.',
      );
    }
    const estimate = estimateOf(run);
    if (!estimate) {
      throw new DomainError('ILLEGAL_STATE_TRANSITION', 'Estimate this search before running it.');
    }
    if (estimate.requiresConfirmation && !body.confirmed) {
      throw new DomainError(
        'PRECONDITION_REQUIRED',
        `This search may add up to ${estimate.contacts.toLocaleString('en-US')} contacts. Confirm to run it.`,
        {
          extensions: {
            reason: 'CONFIRMATION_REQUIRED',
            contacts: estimate.contacts,
            threshold: estimate.threshold,
          },
        },
      );
    }
    await this.connection(access);
    // Stored-contact limit (PRD §8.3, 10-billing §4): pre-check here, per batch in the runner.
    const [used, limit] = await Promise.all([
      access.db.contact.count({ where: { workspaceId: access.workspaceId, deletedAt: null } }),
      this.limits.limitFor(access.workspaceId, 'contactsStored'),
    ]);
    this.limits.assertWithin(
      'contactsStored',
      used,
      limit,
      'Delete contacts you no longer need, or upgrade, to discover more.',
    );
    await this.limiter.consume(
      START_LIMIT,
      access.workspaceId,
      'Too many discovery runs recently. Try again later.',
    );

    await access.db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`discovery:${run.icpId}`}, 0))`;
      const active = await tx.discoveryRun.count({
        where: {
          workspaceId: access.workspaceId,
          icpId: run.icpId,
          status: { in: ['QUEUED', 'RUNNING'] },
        },
      });
      if (active) {
        throw new DomainError('CONFLICT', 'A discovery run for this ICP is already running.');
      }
      const moved = await tx.discoveryRun.updateMany({
        where: { id: runId, workspaceId: access.workspaceId, status: 'AWAITING_CONFIRMATION' },
        data: {
          status: 'QUEUED',
          confirmedAt: estimate.requiresConfirmation ? new Date() : null,
          rowVersion: { increment: 1 },
        },
      });
      if (moved.count === 0) {
        throw new DomainError('CONFLICT', 'This discovery run changed. Reload and try again.');
      }
      await this.audit.record(
        {
          action: 'discovery.started',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'discovery_run',
          targetId: runId,
          metadata: {
            icpId: run.icpId,
            companies: estimate.companiesToSearch,
            contacts: estimate.contacts,
            confirmed: estimate.requiresConfirmation,
          },
        },
        meta,
        tx,
      );
    });
    await this.jobs.enqueue({
      workspaceId: access.workspaceId,
      runId,
      actorUserId: access.userId,
      requestId: meta.requestId ?? 'api',
    });
    return this.queries.get(access, runId);
  }

  /** DISC-03 AC5: a queued run stops at once; a running one stops after the current company. */
  async cancel(access: WorkspaceAccess, runId: string, meta: RequestMeta): Promise<DiscoveryRun> {
    const run = await this.row(access, runId);
    if (!canCancelDiscovery(run.status)) {
      throw new DomainError('ILLEGAL_STATE_TRANSITION', 'This discovery run has already finished.');
    }
    const now = new Date();
    const stopped = await access.db.discoveryRun.updateMany({
      where: {
        id: runId,
        workspaceId: access.workspaceId,
        status: { in: ['PLANNED', 'AWAITING_CONFIRMATION', 'QUEUED'] },
      },
      data: {
        status: 'CANCELED',
        cancelRequestedAt: now,
        finishedAt: now,
        rowVersion: { increment: 1 },
      },
    });
    if (stopped.count === 0) {
      await access.db.discoveryRun.updateMany({
        where: {
          id: runId,
          workspaceId: access.workspaceId,
          status: 'RUNNING',
          cancelRequestedAt: null,
        },
        data: { cancelRequestedAt: now, rowVersion: { increment: 1 } },
      });
    }
    await this.audit.record(
      {
        action: 'discovery.canceled',
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        targetType: 'discovery_run',
        targetId: runId,
        metadata: { status: run.status },
      },
      meta,
      access.db,
    );
    return this.queries.get(access, runId);
  }

  private async row(access: WorkspaceAccess, runId: string) {
    const run = await access.db.discoveryRun.findFirst({
      where: { id: runId, workspaceId: access.workspaceId },
      select: { id: true, status: true, icpId: true, estimate: true, queryPlan: true },
    });
    if (!run) throw new DomainError('NOT_FOUND', 'Discovery run not found.');
    return run;
  }

  /** The workspace's data-provider connection, usable for discovery. */
  private async connection(access: WorkspaceAccess): Promise<DataConnection> {
    const row = await access.db.providerConnection.findFirst({
      where: {
        workspaceId: access.workspaceId,
        category: 'DATA',
        provider: { in: [...BYOK_PROVIDER_KEYS] },
        revokedAt: null,
      },
      select: { id: true, provider: true, status: true },
      orderBy: { createdAt: 'asc' },
    });
    const def = row ? providerDefinition(row.provider) : null;
    if (!row || !def) {
      throw new DomainError(
        'UNPROCESSABLE',
        'Connect a data provider (Channels) before running discovery.',
        { extensions: { reason: 'NO_DATA_PROVIDER' } },
      );
    }
    if (!isProviderAvailable(def, this.env.INTEGRATIONS_MODE)) {
      throw new DomainError('UNPROCESSABLE', `${def.name} discovery is not available yet.`, {
        extensions: { reason: 'PROVIDER_UNAVAILABLE', provider: def.key },
      });
    }
    if (row.status === 'ERROR') {
      throw new DomainError(
        'UNPROCESSABLE',
        `Your ${def.name} key needs attention. Fix it on the Channels page, then try again.`,
        { extensions: { reason: 'DATA_PROVIDER_ERROR', provider: def.key } },
      );
    }
    return { id: row.id, provider: def.key };
  }

  /**
   * DISC-02 AC2: matching companies from the provider's free search, and the remaining searches
   * on the customer's plan. The numbers are computed here, never by a model (AIC-ACT-PLAN). A
   * provider failure leaves the run PLANNED with the reason, so the user can fix and retry.
   */
  private async estimate(
    access: WorkspaceAccess,
    runId: string,
    plan: SearchPlan,
    connection: DataConnection,
  ): Promise<void> {
    const ctx = {
      workspaceId: access.workspaceId,
      provider: connection.provider,
      connectionId: connection.id,
      actorUserId: access.userId,
      entityType: 'discovery_run',
      entityId: runId,
      interactive: true,
    };
    try {
      const search = await this.caller.call(ctx, {
        name: 'company.search',
        rpm: 50,
        run: (adapter, http) => {
          if (!adapter.companySearch)
            throw new Error(`${connection.provider} cannot search companies`);
          return adapter.companySearch.searchCompanies(http, plan.company, DISCOVERY_MAX_COMPANIES);
        },
        units: (v) => v.companies.length,
      });
      let remaining: number | null = null;
      try {
        remaining = (
          await this.caller.call(ctx, {
            name: 'account.quota',
            run: (adapter, http) =>
              adapter.searchQuota?.searchesRemaining(http) ?? Promise.resolve(null),
          })
        ).value;
      } catch {
        // The quota is a hint for the user; the estimate stands without it.
      }
      const estimate = buildEstimate({
        plan,
        total: search.value.total,
        companies: search.value.companies,
        providerSearchesRemaining: remaining,
        ignored: search.value.ignored,
        now: new Date(),
      });
      await access.db.discoveryRun.updateMany({
        where: {
          id: runId,
          workspaceId: access.workspaceId,
          status: { in: ['PLANNED', 'AWAITING_CONFIRMATION'] },
        },
        data: {
          status: 'AWAITING_CONFIRMATION',
          estimate,
          estimateError: Prisma.DbNull,
          requiresConfirmation: estimate.requiresConfirmation,
        },
      });
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      this.logger.warn(
        { workspaceId: access.workspaceId, runId, kind: error.kind },
        'Discovery estimate failed',
      );
      await access.db.discoveryRun.updateMany({
        where: {
          id: runId,
          workspaceId: access.workspaceId,
          status: { in: ['PLANNED', 'AWAITING_CONFIRMATION'] },
        },
        data: {
          status: 'PLANNED',
          estimate: Prisma.DbNull,
          requiresConfirmation: false,
          estimateError: { code: error.kind, message: providerFailureMessage(error) },
        },
      });
    }
  }
}
