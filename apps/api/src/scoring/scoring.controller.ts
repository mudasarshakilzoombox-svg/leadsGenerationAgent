import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  type DisqualifyLeadRequest,
  DisqualifyLeadRequestSchema,
  type IcpScoring,
  type LeadScoreCard,
  type RescoreLeadsRequest,
  RescoreLeadsRequestSchema,
  type TierOverrideRequest,
  TierOverrideRequestSchema,
} from '@lga/contracts';
import {
  LeadScoringService,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { Response } from 'express';
import { CurrentAccess, Meta, RequirePermission, UuidParamPipe } from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';

/**
 * Lead scores (PRD SCO-03, SCO-04; ADR-0052): people override a lead's tier or disqualify it,
 * with a reason, and undo either; the active version of an ICP rescores every lead of that ICP.
 * Writes need `contacts.edit` (Owner, Admin, Member). Each answer is the lead's score card.
 */
@Controller('workspaces/:workspaceId')
@UseGuards(TenantGuard)
export class ScoringController {
  constructor(private readonly scoring: LeadScoringService) {}

  @Put('leads/:leadId/tier-override')
  @RequirePermission('contacts.edit')
  overrideTier(
    @Param('leadId', UuidParamPipe) leadId: string,
    @Body(new ZodValidationPipe(TierOverrideRequestSchema)) body: TierOverrideRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<LeadScoreCard> {
    return this.scoring.overrideTier(access, leadId, body, meta);
  }

  @Delete('leads/:leadId/tier-override')
  @RequirePermission('contacts.edit')
  clearOverride(
    @Param('leadId', UuidParamPipe) leadId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<LeadScoreCard> {
    return this.scoring.clearOverride(access, leadId, meta);
  }

  @Post('leads/:leadId/disqualify')
  @HttpCode(200)
  @RequirePermission('contacts.edit')
  disqualify(
    @Param('leadId', UuidParamPipe) leadId: string,
    @Body(new ZodValidationPipe(DisqualifyLeadRequestSchema)) body: DisqualifyLeadRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<LeadScoreCard> {
    return this.scoring.disqualify(access, leadId, body, meta);
  }

  @Post('leads/:leadId/requalify')
  @HttpCode(200)
  @RequirePermission('contacts.edit')
  requalify(
    @Param('leadId', UuidParamPipe) leadId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<LeadScoreCard> {
    return this.scoring.requalify(access, leadId, meta);
  }

  /** 202: the leads are queued; poll GET icps/:icpId/scoring for progress (SCO-04). */
  @Post('leads/rescore')
  @HttpCode(202)
  @RequirePermission('contacts.edit')
  rescore(
    @Body(new ZodValidationPipe(RescoreLeadsRequestSchema)) body: RescoreLeadsRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<IcpScoring> {
    return this.scoring.rescore(access, body.icpId, meta);
  }

  @Get('icps/:icpId/scoring')
  icpScoring(
    @Param('icpId', UuidParamPipe) icpId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Res({ passthrough: true }) res: Response,
  ): Promise<IcpScoring> {
    res.setHeader('Cache-Control', 'no-store');
    return this.scoring.icpScoring(access, icpId);
  }
}
