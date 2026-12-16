import {
  Body,
  Controller,
  Get,
  Headers,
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
  type ApprovePassingRequest,
  ApprovePassingRequestSchema,
  type ApprovePassingResult,
  type BulkApproveRequest,
  BulkApproveRequestSchema,
  type BulkApproveResult,
  type DraftDetail,
  type DraftPage,
  DraftQuerySchema,
  type DraftSummary,
  type EditDraftRequest,
  EditDraftRequestSchema,
  type GenerateDraftsRequest,
  GenerateDraftsRequestSchema,
  type GenerateDraftsResult,
  type RegenerateDraftRequest,
  RegenerateDraftRequestSchema,
} from '@lga/contracts';
import {
  DomainError,
  DraftGenerationService,
  DraftsService,
  formatEtag,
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
 * Copywriter drafts and the review queue (P3.3: CAM-04, CAM-05, APR-01, APR-02; ADR-0058).
 * Generating spends credits (verified email, Idempotency-Key); approving needs `drafts.approve`,
 * and Members approve only drafts of campaigns they created (checked by the service).
 */
@Controller('workspaces/:workspaceId')
@UseGuards(TenantGuard)
export class DraftsController {
  constructor(
    private readonly generation: DraftGenerationService,
    private readonly drafts: DraftsService,
  ) {}

  @Get('campaigns/:campaignId/drafts/summary')
  summary(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<DraftSummary> {
    return this.generation.summary(access, campaignId);
  }

  /** CAM-04: one draft per enrolled lead without a live draft for the step (1 credit each). */
  @Post('campaigns/:campaignId/drafts/generate')
  @RequirePermission('drafts.generate')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  generate(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Body(new ZodValidationPipe(GenerateDraftsRequestSchema)) body: GenerateDraftsRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<GenerateDraftsResult> {
    return this.generation.generate(access, campaignId, body, meta);
  }

  @Get('campaigns/:campaignId/drafts')
  list(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Query(new ZodValidationPipe(DraftQuerySchema)) query: z.infer<typeof DraftQuerySchema>,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<DraftPage> {
    return this.drafts.list(access, campaignId, query);
  }

  /** APR-01: approve every listed draft without a blocking issue (≤ 500). */
  @Post('drafts/bulk-approve')
  @RequirePermission('drafts.approve')
  @HttpCode(200)
  bulkApprove(
    @Body(new ZodValidationPipe(BulkApproveRequestSchema)) body: BulkApproveRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<BulkApproveResult> {
    return this.drafts.bulkApprove(access, body, meta);
  }

  /**
   * APR-01 AC5 "Approve all that pass" (ADR-0064): every draft of the campaign with no lint issue
   * and no injection suspicion, a person's one click. 409 when far more pass than they confirmed.
   */
  @Post('campaigns/:campaignId/drafts/approve-passing')
  @RequirePermission('drafts.approve')
  @HttpCode(200)
  approvePassing(
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Body(new ZodValidationPipe(ApprovePassingRequestSchema)) body: ApprovePassingRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<ApprovePassingResult> {
    return this.drafts.approvePassing(access, campaignId, body, meta);
  }

  @Get('drafts/:draftId')
  async detail(
    @Param('draftId', UuidParamPipe) draftId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DraftDetail> {
    return withEtag(res, await this.drafts.detail(access, draftId));
  }

  /** APR-01 AC3: edit (re-linted); `approve` saves the edit as the approved version. */
  @Patch('drafts/:draftId')
  @RequirePermission('drafts.generate')
  async edit(
    @Param('draftId', UuidParamPipe) draftId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(EditDraftRequestSchema)) body: EditDraftRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DraftDetail> {
    if (body.approve && !access.can('drafts.approve')) {
      throw new DomainError('PERMISSION_DENIED', 'You cannot approve drafts in this workspace.');
    }
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.drafts.edit(access, draftId, expected, body, meta));
  }

  @Post('drafts/:draftId/approve')
  @RequirePermission('drafts.approve')
  @HttpCode(200)
  async approve(
    @Param('draftId', UuidParamPipe) draftId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DraftDetail> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.drafts.approve(access, draftId, expected, meta));
  }

  /** A new version (1 credit; L0 re-renders the template for free); the old one is replaced. */
  @Post('drafts/:draftId/regenerate')
  @RequirePermission('drafts.generate')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  async regenerate(
    @Param('draftId', UuidParamPipe) draftId: string,
    @Body(new ZodValidationPipe(RegenerateDraftRequestSchema)) body: RegenerateDraftRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DraftDetail> {
    return withEtag(res, await this.drafts.regenerate(access, draftId, body, meta));
  }

  /** Reject = don't email this lead (the enrollment is stopped). */
  @Post('drafts/:draftId/reject')
  @RequirePermission('drafts.approve')
  @HttpCode(200)
  async reject(
    @Param('draftId', UuidParamPipe) draftId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DraftDetail> {
    return withEtag(res, await this.drafts.reject(access, draftId, meta));
  }
}

function withEtag(res: Response, draft: DraftDetail): DraftDetail {
  res.setHeader('ETag', formatEtag(draft.rowVersion));
  res.setHeader('Cache-Control', 'no-store');
  return draft;
}
