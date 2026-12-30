import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import {
  type Analytics,
  type CampaignReport,
  type CampaignResultsExportRequest,
  CampaignResultsExportRequestSchema,
  type Deliverability,
  FullExportRequestSchema,
  RangeQuerySchema,
  type Usage,
} from '@lga/contracts';
import {
  type CsvFile,
  InsightsQueries,
  RateLimiter,
  ReportExports,
  ReportQueries,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { Response } from 'express';
import type { z } from 'zod';
import {
  AllowRestrictedWorkspace,
  CurrentAccess,
  Meta,
  RequirePermission,
  RequireRecentAuth,
  UuidParamPipe,
} from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';

type RangeQuery = z.infer<typeof RangeQuerySchema>;
const RANGE = new ZodValidationPipe(RangeQuerySchema);

/** Expensive reads (03-api §8). */
const READ_LIMIT = { scope: 'ws:analytics', limit: 60, windowSeconds: 60 } as const;

/**
 * Reports (PRD ANA-01 to ANA-04) and CSV exports (ANA-08), ADR-0068. Every role may read reports;
 * exports are for Owners and Admins after a recent re-auth.
 */
@Controller('workspaces/:workspaceId')
@UseGuards(TenantGuard)
export class AnalyticsController {
  constructor(
    private readonly insights: InsightsQueries,
    private readonly reports: ReportQueries,
    private readonly exports: ReportExports,
    private readonly limiter: RateLimiter,
  ) {}

  @Get('analytics')
  async analytics(
    @CurrentAccess() access: WorkspaceAccess,
    @Query(RANGE) query: RangeQuery,
  ): Promise<Analytics> {
    await this.limiter.consume(READ_LIMIT, access.workspaceId);
    return this.insights.analytics(access, query.range);
  }

  @Get('analytics/deliverability')
  async deliverability(
    @CurrentAccess() access: WorkspaceAccess,
    @Query(RANGE) query: RangeQuery,
  ): Promise<Deliverability> {
    await this.limiter.consume(READ_LIMIT, access.workspaceId);
    return this.reports.deliverability(access, query.range);
  }

  @Get('analytics/usage')
  async usage(
    @CurrentAccess() access: WorkspaceAccess,
    @Query(RANGE) query: RangeQuery,
  ): Promise<Usage> {
    await this.limiter.consume(READ_LIMIT, access.workspaceId);
    return this.reports.usage(access, query.range);
  }

  @Get('analytics/campaigns/:campaignId')
  async campaign(
    @CurrentAccess() access: WorkspaceAccess,
    @Param('campaignId', UuidParamPipe) campaignId: string,
    @Query(RANGE) query: RangeQuery,
  ): Promise<CampaignReport> {
    await this.limiter.consume(READ_LIMIT, access.workspaceId);
    return this.reports.campaign(access, campaignId, query.range);
  }

  @Post('exports/leads')
  @AllowRestrictedWorkspace()
  @RequirePermission('contacts.export')
  @RequireRecentAuth()
  @HttpCode(200)
  async exportLeads(
    @Body(new ZodValidationPipe(FullExportRequestSchema)) _body: Record<string, never>,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return csv(res, await this.exports.leads(access, meta));
  }

  @Post('exports/campaign-results')
  @AllowRestrictedWorkspace()
  @RequirePermission('contacts.export')
  @RequireRecentAuth()
  @HttpCode(200)
  async exportCampaignResults(
    @Body(new ZodValidationPipe(CampaignResultsExportRequestSchema))
    body: CampaignResultsExportRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return csv(res, await this.exports.campaignResults(access, body.range, meta));
  }

  @Post('exports/meetings')
  @AllowRestrictedWorkspace()
  @RequirePermission('contacts.export')
  @RequireRecentAuth()
  @HttpCode(200)
  async exportMeetings(
    @Body(new ZodValidationPipe(FullExportRequestSchema)) _body: Record<string, never>,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return csv(res, await this.exports.meetings(access, meta));
  }
}

function csv(res: Response, file: CsvFile): StreamableFile {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Export-Count', String(file.count));
  return new StreamableFile(file.stream, {
    type: 'text/csv; charset=utf-8',
    disposition: `attachment; filename="${file.fileName}"`,
  });
}
