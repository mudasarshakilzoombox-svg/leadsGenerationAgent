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
  type GenerateIcpsRequest,
  GenerateIcpsRequestSchema,
  type IcpCompare,
  type IcpDetail,
  type IcpGeneration,
  type IcpVersion,
  type ProfileIcps,
  type UpdateIcpRequest,
  UpdateIcpRequestSchema,
} from '@lga/contracts';
import {
  formatEtag,
  IcpGenerationService,
  IcpQueries,
  IcpsService,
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
 * PRD ICP-01 to ICP-03 (ADR-0042): generate ICP proposals, edit them (editing an ACTIVE version
 * creates the next version), activate, archive, history and compare. Generating is an AI call
 * that may spend credits: Idempotency-Key and a verified email.
 */
@Controller('workspaces/:workspaceId')
@UseGuards(TenantGuard)
export class IcpsController {
  constructor(
    private readonly queries: IcpQueries,
    private readonly icps: IcpsService,
    private readonly generations: IcpGenerationService,
  ) {}

  @Get('business-profiles/:profileId/icps')
  async forProfile(
    @Param('profileId', UuidParamPipe) profileId: string,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<ProfileIcps> {
    return this.queries.forProfile(access, profileId);
  }

  /** ICP-01: propose 1–3 ICPs from the profile and optional hints. 202 + Location. */
  @Post('business-profiles/:profileId/icp-generations')
  @RequirePermission('icp.edit')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  async generate(
    @Param('profileId', UuidParamPipe) profileId: string,
    @Body(new ZodValidationPipe(GenerateIcpsRequestSchema)) body: GenerateIcpsRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<IcpGeneration> {
    const generation = await this.generations.request(access, profileId, body.hints, meta);
    res.location(
      `/${API_PREFIX}/workspaces/${access.workspaceId}/icp-generations/${generation.id}`,
    );
    return generation;
  }

  @Get('icp-generations/:generationId')
  async generation(
    @Param('generationId', UuidParamPipe) generationId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Res({ passthrough: true }) res: Response,
  ): Promise<IcpGeneration> {
    res.setHeader('Cache-Control', 'no-store');
    return this.queries.generation(access, generationId);
  }

  @Get('icps/:icpId')
  async get(
    @Param('icpId', UuidParamPipe) icpId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Res({ passthrough: true }) res: Response,
  ): Promise<IcpDetail> {
    return withEtag(res, await this.queries.detail(access, icpId));
  }

  /** ICP-02/03: a DRAFT is edited in place; an ACTIVE version gets a new DRAFT version. */
  @Patch('icps/:icpId')
  @SupportWritable()
  @RequirePermission('icp.edit')
  async update(
    @Param('icpId', UuidParamPipe) icpId: string,
    @Body(new ZodValidationPipe(UpdateIcpRequestSchema)) body: UpdateIcpRequest,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<IcpDetail> {
    const expected = parseIfMatch(ifMatch);
    const result = await this.icps.update(access, icpId, body, expected, meta);
    if (result.newVersion)
      res.location(`/${API_PREFIX}/workspaces/${access.workspaceId}/icps/${result.icp.id}`);
    return withEtag(res, result.icp);
  }

  /** ICP-03 AC1: activate (archives the lineage's current ACTIVE version). Audited. */
  @Post('icps/:icpId/activate')
  @RequirePermission('icp.edit')
  @HttpCode(200)
  async activate(
    @Param('icpId', UuidParamPipe) icpId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<IcpDetail> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.icps.activate(access, icpId, expected, meta));
  }

  @Post('icps/:icpId/archive')
  @RequirePermission('icp.edit')
  @HttpCode(200)
  async archive(
    @Param('icpId', UuidParamPipe) icpId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<IcpDetail> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.icps.archive(access, icpId, expected, meta));
  }

  @Get('icps/:icpId/versions')
  async versions(
    @Param('icpId', UuidParamPipe) icpId: string,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<{ data: IcpVersion[] }> {
    return { data: await this.queries.versions(access, icpId) };
  }

  /** "Compare with previous" (ICP-03): fields changed from the previous version. */
  @Get('icps/:icpId/compare')
  async compare(
    @Param('icpId', UuidParamPipe) icpId: string,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<IcpCompare> {
    return this.queries.compare(access, icpId);
  }
}

function withEtag(res: Response, icp: IcpDetail): IcpDetail {
  res.setHeader('ETag', formatEtag(icp.rowVersion));
  res.setHeader('Cache-Control', 'no-store');
  return icp;
}
