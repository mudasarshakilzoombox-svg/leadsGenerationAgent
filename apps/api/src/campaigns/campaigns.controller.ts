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
  type CampaignEnrollmentPage,
  CampaignEnrollmentQuerySchema,
  type CampaignSetup,
  type CreateCampaignRequest,
  CreateCampaignRequestSchema,
  type EnrollmentPreview,
  type EnrollmentRequest,
  EnrollmentRequestSchema,
  type EnrollmentResult,
  type RemoveEnrollmentsRequest,
  RemoveEnrollmentsRequestSchema,
  type ReplaceSequenceRequest,
  type StopEnrollmentsRequest,
  StopEnrollmentsRequestSchema,
  type StopEnrollmentsResult,
  ReplaceSequenceRequestSchema,
  type UpdateCampaignRequest,
  UpdateCampaignRequestSchema,
} from '@lga/contracts';
import {
  CampaignQueries,
  CampaignsService,
  CampaignStepsService,
  EnrollmentsService,
  formatEtag,
  parseIfMatch,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { Response } from 'express';
import type { z } from 'zod';
import { API_PREFIX } from '../api-prefix.js';
import { CurrentAccess, Meta, RequirePermission, UuidParamPipe } from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor.js';

/**
 * Campaign model (P3.2: CAM-01 wizard, CAM-02 enrollment, CAM-03 sequence, CAM-06 schedule,
 * CAM-07 senders; ADR-0057). Writes need `campaigns.edit`; the campaign list and detail reads
 * are in DashboardController. Launch and approval arrive with P3.3/P3.4.
 */
@Controller('workspaces/:workspaceId/campaigns')
@UseGuards(TenantGuard)
export class CampaignsController {
  constructor(
    private readonly campaigns: CampaignsService,
    private readonly steps: CampaignStepsService,
    private readonly enrollments: EnrollmentsService,
    private readonly queries: CampaignQueries,
  ) {}

  /** CAM-01: a Draft campaign with the workspace's send window and the default sequence. */
  @Post()
  @RequirePermission('campaigns.edit')
  @UseInterceptors(IdempotencyInterceptor)
  async create(
    @Body(new ZodValidationPipe(CreateCampaignRequestSchema)) body: CreateCampaignRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CampaignSetup> {
    const { id } = await this.campaigns.create(access, body, meta);
    res.location(`/${API_PREFIX}/workspaces/${access.workspaceId}/campaigns/${id}`);
    return withEtag(res, await this.queries.setup(access, id));
  }

  /** Everything the wizard edits, with an ETag for autosave. */
  @Get(':campaignId/setup')
  async setup(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CampaignSetup> {
    return withEtag(res, await this.queries.setup(access, campaignId));
  }

  /** CAM-01 AC2 autosave, CAM-06 schedule, CAM-07 senders (If-Match). */
  @Patch(':campaignId')
  @RequirePermission('campaigns.edit')
  async update(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(UpdateCampaignRequestSchema)) body: UpdateCampaignRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CampaignSetup> {
    const expected = parseIfMatch(ifMatch);
    await this.campaigns.update(access, campaignId, expected, body, meta);
    return withEtag(res, await this.queries.setup(access, campaignId));
  }

  @Post(':campaignId/archive')
  @RequirePermission('campaigns.edit')
  @HttpCode(200)
  async archive(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CampaignSetup> {
    const expected = parseIfMatch(ifMatch);
    await this.campaigns.archive(access, campaignId, expected, meta);
    return withEtag(res, await this.queries.setup(access, campaignId));
  }

  /** CAM-03: the whole sequence, in order (If-Match on the campaign). */
  @Put(':campaignId/steps')
  @RequirePermission('campaigns.edit')
  async replaceSteps(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(ReplaceSequenceRequestSchema)) body: ReplaceSequenceRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CampaignSetup> {
    const expected = parseIfMatch(ifMatch);
    await this.steps.replaceSequence(access, campaignId, expected, body, meta);
    return withEtag(res, await this.queries.setup(access, campaignId));
  }

  @Get(':campaignId/enrollments')
  enrollmentList(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Query(new ZodValidationPipe(CampaignEnrollmentQuerySchema))
    query: z.infer<typeof CampaignEnrollmentQuerySchema>,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<CampaignEnrollmentPage> {
    return this.queries.enrollments(access, campaignId, query);
  }

  /** CAM-02 AC2: counts by reason before anything is written. */
  @Post(':campaignId/enrollments/preview')
  @RequirePermission('campaigns.edit')
  @HttpCode(200)
  preview(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Body(new ZodValidationPipe(EnrollmentRequestSchema)) body: EnrollmentRequest,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<EnrollmentPreview> {
    return this.enrollments.preview(access, campaignId, body.source);
  }

  @Post(':campaignId/enrollments')
  @RequirePermission('campaigns.edit')
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(200)
  enroll(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Body(new ZodValidationPipe(EnrollmentRequestSchema)) body: EnrollmentRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<EnrollmentResult> {
    return this.enrollments.enroll(access, campaignId, body.source, meta);
  }

  @Post(':campaignId/enrollments/remove')
  @RequirePermission('campaigns.edit')
  @HttpCode(200)
  remove(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Body(new ZodValidationPipe(RemoveEnrollmentsRequestSchema)) body: RemoveEnrollmentsRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<{ removed: number }> {
    return this.enrollments.remove(access, campaignId, body, meta);
  }

  /** SND-07: stop live leads by hand (≤ 500 ids); returns `{updated, skipped}`. */
  @Post(':campaignId/enrollments/stop')
  @RequirePermission('campaigns.edit')
  @HttpCode(200)
  stop(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Body(new ZodValidationPipe(StopEnrollmentsRequestSchema)) body: StopEnrollmentsRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<StopEnrollmentsResult> {
    return this.enrollments.stop(access, campaignId, body, meta);
  }
}

function withEtag(res: Response, setup: CampaignSetup): CampaignSetup {
  res.setHeader('ETag', formatEtag(setup.rowVersion));
  res.setHeader('Cache-Control', 'no-store');
  return setup;
}
