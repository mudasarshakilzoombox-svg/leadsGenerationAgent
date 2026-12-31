import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  type AnalysisRun,
  type AnalyzeBusinessProfileRequest,
  AnalyzeBusinessProfileRequestSchema,
  type BusinessProfileDetail,
  type BusinessProfileList,
  BusinessProfileListQuerySchema,
  type CreateBusinessProfileRequest,
  type CreateOfferingRequest,
  CreateOfferingRequestSchema,
  type OfferingSummary,
  type ReorderOfferingsRequest,
  ReorderOfferingsRequestSchema,
  type UpdateOfferingRequest,
  UpdateOfferingRequestSchema,
  CreateBusinessProfileRequestSchema,
  type CreateBusinessProfileResponse,
  type UpdateBusinessProfileRequest,
  UpdateBusinessProfileRequestSchema,
} from '@lga/contracts';
import {
  BusinessProfileQueries,
  BusinessProfilesService,
  formatEtag,
  OfferingsService,
  parseIfMatch,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { Response } from 'express';
import { API_PREFIX } from '../api-prefix.js';
import {
  SupportWritable,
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
    private readonly offerings: OfferingsService,
  ) {}

  /** BIZ-06: the workspace's businesses and the plan usage (PRD §8.3). */
  @Get('business-profiles')
  async list(
    @Query(new ZodValidationPipe(BusinessProfileListQuerySchema))
    query: { archived: 'true' | 'false' },
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<BusinessProfileList> {
    return this.queries.list(access, query.archived === 'true');
  }

  /** BIZ-06: archive to free a plan slot. The profile becomes read-only. */
  @Post('business-profiles/:profileId/archive')
  @RequirePermission('business.edit')
  @HttpCode(200)
  async archive(
    @Param('profileId', UuidParamPipe) profileId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BusinessProfileDetail> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.profiles.archive(access, profileId, expected, meta));
  }

  /** Restoring takes a plan slot again (402 QUOTA_EXCEEDED at the limit). */
  @Post('business-profiles/:profileId/unarchive')
  @RequirePermission('business.edit')
  @HttpCode(200)
  async unarchive(
    @Param('profileId', UuidParamPipe) profileId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<BusinessProfileDetail> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.profiles.unarchive(access, profileId, expected, meta));
  }

  /** BIZ-04: add an offering (it belongs to the user, never overwritten by re-analysis). */
  @Post('business-profiles/:profileId/offerings')
  @SupportWritable()
  @RequirePermission('business.edit')
  async createOffering(
    @Param('profileId', UuidParamPipe) profileId: string,
    @Body(new ZodValidationPipe(CreateOfferingRequestSchema)) body: CreateOfferingRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<OfferingSummary> {
    return this.offerings.create(access, profileId, body, meta);
  }

  /** BIZ-04: edit, archive or restore an offering. */
  @Patch('business-profiles/:profileId/offerings/:offeringId')
  @SupportWritable()
  @RequirePermission('business.edit')
  async updateOffering(
    @Param('profileId', UuidParamPipe) profileId: string,
    @Param('offeringId', UuidParamPipe) offeringId: string,
    @Body(new ZodValidationPipe(UpdateOfferingRequestSchema)) body: UpdateOfferingRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<OfferingSummary> {
    return this.offerings.update(access, profileId, offeringId, body, meta);
  }

  /** BIZ-04: the full order of the active offerings. */
  @Put('business-profiles/:profileId/offerings/order')
  @SupportWritable()
  @RequirePermission('business.edit')
  async reorderOfferings(
    @Param('profileId', UuidParamPipe) profileId: string,
    @Body(new ZodValidationPipe(ReorderOfferingsRequestSchema)) body: ReorderOfferingsRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<{ data: OfferingSummary[] }> {
    return { data: await this.offerings.reorder(access, profileId, body, meta) };
  }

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
  @SupportWritable()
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
