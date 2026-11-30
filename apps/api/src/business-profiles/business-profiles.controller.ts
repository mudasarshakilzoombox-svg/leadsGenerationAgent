import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  type AnalysisRun,
  type AnalyzeBusinessProfileRequest,
  AnalyzeBusinessProfileRequestSchema,
  type BusinessProfileDetail,
  type CreateBusinessProfileRequest,
  CreateBusinessProfileRequestSchema,
  type CreateBusinessProfileResponse,
  type UpdateBusinessProfileRequest,
  UpdateBusinessProfileRequestSchema,
} from '@lga/contracts';
import {
  BusinessProfileQueries,
  BusinessProfilesService,
  formatEtag,
  parseIfMatch,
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
 * PRD BIZ-01 to BIZ-03: business profiles, website analysis and the profile review. Creating and
 * analysing are external effects (crawl, AI) and may spend credits, so both take an
 * Idempotency-Key and need a verified email. Progress is polled from `analysis-runs/:runId`.
 */
@Controller('workspaces/:workspaceId')
@UseGuards(TenantGuard)
export class BusinessProfilesController {
  constructor(
    private readonly profiles: BusinessProfilesService,
    private readonly queries: BusinessProfileQueries,
  ) {}

  @Post('business-profiles')
  @RequirePermission('business.edit')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  async create(
    @Body(new ZodValidationPipe(CreateBusinessProfileRequestSchema))
    body: CreateBusinessProfileRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CreateBusinessProfileResponse> {
    const created = await this.profiles.create(access, body, meta);
    const base = `/${API_PREFIX}/workspaces/${access.workspaceId}`;
    if (created.analysis) {
      res.status(202);
      res.location(`${base}/analysis-runs/${created.analysis.id}`);
    } else {
      res.status(201);
      res.location(`${base}/business-profiles/${created.profile.id}`);
    }
    res.setHeader('ETag', formatEtag(created.profile.rowVersion));
    return created;
  }

  @Get('business-profiles/:profileId')
  async get(
    @Param('profileId', UuidParamPipe) profileId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BusinessProfileDetail> {
    return withEtag(res, await this.queries.detail(access, profileId));
  }

  /** BIZ-03 AC2: review edits. Every changed field is marked "edited" and survives re-analysis. */
  @Patch('business-profiles/:profileId')
  @RequirePermission('business.edit')
  async update(
    @Param('profileId', UuidParamPipe) profileId: string,
    @Body(new ZodValidationPipe(UpdateBusinessProfileRequestSchema))
    body: UpdateBusinessProfileRequest,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BusinessProfileDetail> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.profiles.update(access, profileId, body, expected, meta));
  }

  /** BIZ-02: (re-)analyse the website, or analyse pasted text. 202 + Location of the run. */
  @Post('business-profiles/:profileId/analyze')
  @RequirePermission('business.edit')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  async analyze(
    @Param('profileId', UuidParamPipe) profileId: string,
    @Body(new ZodValidationPipe(AnalyzeBusinessProfileRequestSchema))
    body: AnalyzeBusinessProfileRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AnalysisRun> {
    const run = await this.profiles.analyze(access, profileId, body, meta);
    res.location(`/${API_PREFIX}/workspaces/${access.workspaceId}/analysis-runs/${run.id}`);
    return run;
  }

  /** BIZ-03 AC3: "Looks right". */
  @Post('business-profiles/:profileId/confirm')
  @RequirePermission('business.edit')
  @HttpCode(200)
  async confirm(
    @Param('profileId', UuidParamPipe) profileId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BusinessProfileDetail> {
    return withEtag(res, await this.profiles.confirm(access, profileId, meta));
  }

  /** BIZ-02 AC2: progress (status, step, page counts). Polled every 3–5 s by the UI. */
  @Get('analysis-runs/:runId')
  async analysis(
    @Param('runId', UuidParamPipe) runId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Res({ passthrough: true }) res: Response,
  ): Promise<AnalysisRun> {
    res.setHeader('Cache-Control', 'no-store');
    return this.queries.analysis(access, runId);
  }
}

function withEtag(res: Response, detail: BusinessProfileDetail): BusinessProfileDetail {
  res.setHeader('ETag', formatEtag(detail.rowVersion));
  res.setHeader('Cache-Control', 'no-store');
  return detail;
}
