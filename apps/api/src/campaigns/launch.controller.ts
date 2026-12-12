import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  type ApprovalPage,
  ApprovalQuerySchema,
  type LaunchChecks,
  type LaunchResult,
  type RejectLaunchRequest,
  RejectLaunchRequestSchema,
} from '@lga/contracts';
import {
  formatEtag,
  LaunchService,
  parseIfMatch,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { Response } from 'express';
import type { z } from 'zod';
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
 * Launch checks, launch and launch approval (P3.3: APR-03, APR-04; ADR-0017, ADR-0058).
 * `campaigns.launch` follows the `launchRequiresApproval` setting: while it is ON, a Member can
 * only submit for approval and an Owner or Admin (not the requester) approves. Pause and resume
 * (SND-07, ADR-0062) live here too.
 */
@Controller('workspaces/:workspaceId')
@UseGuards(TenantGuard)
export class LaunchController {
  constructor(private readonly launch: LaunchService) {}

  @Get('campaigns/:campaignId/launch-checks')
  checks(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<LaunchChecks> {
    return this.launch.checks(access, campaignId);
  }

  @Post('campaigns/:campaignId/launch')
  @RequirePermission('campaigns.launch')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(200)
  async launchNow(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LaunchResult> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.launch.launch(access, campaignId, expected, meta));
  }

  /** SND-07: what blocks a resume, with fix targets (same shape as launch checks). */
  @Get('campaigns/:campaignId/resume-checks')
  resumeChecks(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<LaunchChecks> {
    return this.launch.resumeChecks(access, campaignId);
  }

  /** SND-07: pause an Active campaign; queued sends are released and nothing new starts. */
  @Post('campaigns/:campaignId/pause')
  @RequirePermission('campaigns.edit')
  @HttpCode(200)
  async pause(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LaunchResult> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.launch.pause(access, campaignId, expected, meta));
  }

  /**
   * SND-07: resume a Paused campaign after the resume checks. A bounce-threshold pause needs
   * `campaigns.approve_launch` (checked in the service).
   */
  @Post('campaigns/:campaignId/resume')
  @RequirePermission('campaigns.edit')
  @RequireVerifiedEmail()
  @HttpCode(200)
  async resume(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LaunchResult> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.launch.resume(access, campaignId, expected, meta));
  }

  @Post('campaigns/:campaignId/submit-for-approval')
  @RequirePermission('campaigns.submit_for_approval')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(200)
  async submit(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LaunchResult> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.launch.submit(access, campaignId, expected, meta));
  }

  @Get('campaign-approvals')
  approvals(
    @Query(new ZodValidationPipe(ApprovalQuerySchema)) query: z.infer<typeof ApprovalQuerySchema>,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<ApprovalPage> {
    return this.launch.listApprovals(access, query);
  }

  @Post('campaign-approvals/:approvalId/approve')
  @RequirePermission('campaigns.approve_launch')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(200)
  async approve(
    @Param('approvalId', UuidParamPipe) approvalId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LaunchResult> {
    return withEtag(res, await this.launch.approve(access, approvalId, meta));
  }

  @Post('campaign-approvals/:approvalId/reject')
  @RequirePermission('campaigns.approve_launch')
  @HttpCode(200)
  async reject(
    @Param('approvalId', UuidParamPipe) approvalId: string,
    @Body(new ZodValidationPipe(RejectLaunchRequestSchema)) body: RejectLaunchRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<LaunchResult> {
    return withEtag(res, await this.launch.reject(access, approvalId, body.comment, meta));
  }
}

function withEtag(res: Response, result: LaunchResult): LaunchResult {
  res.setHeader('ETag', formatEtag(result.campaign.rowVersion));
  res.setHeader('Cache-Control', 'no-store');
  return result;
}
