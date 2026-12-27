import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  type CreateDiscoveryRunRequest,
  CreateDiscoveryRunRequestSchema,
  type DiscoveryRun,
  type DiscoveryRunPage,
  type DiscoveryRunQuery,
  DiscoveryRunQuerySchema,
  type StartDiscoveryRunRequest,
  StartDiscoveryRunRequestSchema,
  type UpdateDiscoveryRunRequest,
  UpdateDiscoveryRunRequestSchema,
} from '@lga/contracts';
import {
  DiscoveryQueries,
  DiscoveryService,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { Response } from 'express';
import { API_PREFIX } from '../api-prefix.js';
import {
  CurrentAccess,
  Meta,
  RequirePermission,
  RequireVerifiedEmail,
  UuidParamPipe,
} from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor.js';

/**
 * PRD DISC-02, DISC-03 (ADR-0047): plan a discovery run from an ACTIVE ICP (with the provider's
 * estimate), edit and re-estimate the plan, start it (confirmation above the threshold), cancel
 * it, and poll its progress. Starting spends the customer's own provider searches (0 platform
 * credits), so it takes an Idempotency-Key and needs a verified email.
 */
@Controller('workspaces/:workspaceId/discovery-runs')
@UseGuards(TenantGuard)
export class DiscoveryController {
  constructor(
    private readonly discovery: DiscoveryService,
    private readonly queries: DiscoveryQueries,
  ) {}

  /** DISC-02 AC1/AC2: the plan from the ICP and the estimate. */
  @Post()
  @RequirePermission('prospects.discover')
  @UseInterceptors(IdempotencyInterceptor)
  async create(
    @Body(new ZodValidationPipe(CreateDiscoveryRunRequestSchema)) body: CreateDiscoveryRunRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DiscoveryRun> {
    const run = await this.discovery.create(access, body, meta);
    res.location(`/${API_PREFIX}/workspaces/${access.workspaceId}/discovery-runs/${run.id}`);
    return run;
  }

  /** Run history, newest first (started runs only). */
  @Get()
  list(
    @CurrentAccess() access: WorkspaceAccess,
    @Query(new ZodValidationPipe(DiscoveryRunQuerySchema)) query: DiscoveryRunQuery,
  ): Promise<DiscoveryRunPage> {
    return this.queries.list(access, query);
  }

  /** DISC-03 AC1: progress, polled every 3–10 s while the run is active. */
  @Get(':runId')
  async get(
    @Param('runId', UuidParamPipe) runId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DiscoveryRun> {
    res.setHeader('Cache-Control', 'no-store');
    return this.queries.get(access, runId);
  }

  /** DISC-02 AC1: edit the plan before running; the estimate is refreshed. */
  @Patch(':runId')
  @RequirePermission('prospects.discover')
  update(
    @Param('runId', UuidParamPipe) runId: string,
    @Body(new ZodValidationPipe(UpdateDiscoveryRunRequestSchema)) body: UpdateDiscoveryRunRequest,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<DiscoveryRun> {
    return this.discovery.update(access, runId, body);
  }

  /** DISC-02 AC3, DISC-03: start (202); confirmation required above the threshold. */
  @Post(':runId/start')
  @RequirePermission('prospects.discover')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  async start(
    @Param('runId', UuidParamPipe) runId: string,
    @Body(new ZodValidationPipe(StartDiscoveryRunRequestSchema)) body: StartDiscoveryRunRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DiscoveryRun> {
    const run = await this.discovery.start(access, runId, body, meta);
    res.location(`/${API_PREFIX}/workspaces/${access.workspaceId}/discovery-runs/${run.id}`);
    return run;
  }

  /** DISC-03 AC5: cancel; partial results are kept. */
  @Post(':runId/cancel')
  @RequirePermission('prospects.discover')
  @HttpCode(202)
  cancel(
    @Param('runId', UuidParamPipe) runId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<DiscoveryRun> {
    return this.discovery.cancel(access, runId, meta);
  }
}
