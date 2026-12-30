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
  StreamableFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  type ConfirmDsarIdentity,
  ConfirmDsarIdentitySchema,
  type CreateDsarRequest,
  CreateDsarRequestSchema,
  type DsarDetail,
  type DsarList,
  type DsarListQuery,
  DsarListQuerySchema,
  type RejectDsarRequest,
  RejectDsarRequestSchema,
  type UpdateDsarRequest,
  UpdateDsarRequestSchema,
} from '@lga/contracts';
import {
  DsarService,
  formatEtag,
  parseIfMatch,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { Response } from 'express';
import { API_PREFIX } from '../api-prefix.js';
import {
  AllowRestrictedWorkspace,
  CurrentAccess,
  Meta,
  RequirePermission,
  RequireRecentAuth,
  UuidParamPipe,
} from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor.js';

/**
 * PRD CMP-04 (ADR-0059): data subject requests. Owners and Admins (`compliance.manage`) log
 * access, erasure and objection requests, track identity and the 30-day due date, download the
 * access export and run the erasure or objection. Running an action or downloading data needs a
 * recent re-auth (403 REAUTH_REQUIRED). Every change is audited without the address.
 */
@Controller('workspaces/:workspaceId/dsar-requests')
@UseGuards(TenantGuard)
export class DsarController {
  constructor(private readonly dsar: DsarService) {}

  @Get()
  @RequirePermission('compliance.manage')
  list(
    @CurrentAccess() access: WorkspaceAccess,
    @Query(new ZodValidationPipe(DsarListQuerySchema)) query: DsarListQuery,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DsarList> {
    res.setHeader('Cache-Control', 'no-store');
    return this.dsar.list(access, query);
  }

  /** AC1: 201 with the request; 409 DSAR_ALREADY_OPEN when one of the type is open. */
  @Post()
  @RequirePermission('compliance.manage')
  @UseInterceptors(IdempotencyInterceptor)
  async create(
    @Body(new ZodValidationPipe(CreateDsarRequestSchema)) body: CreateDsarRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DsarDetail> {
    const detail = await this.dsar.create(access, body, meta);
    res.location(`/${API_PREFIX}/workspaces/${access.workspaceId}/dsar-requests/${detail.id}`);
    return withEtag(res, detail);
  }

  @Get(':requestId')
  @RequirePermission('compliance.manage')
  async detail(
    @Param('requestId', UuidParamPipe) requestId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DsarDetail> {
    return withEtag(res, await this.dsar.detail(access, requestId));
  }

  @Patch(':requestId')
  @RequirePermission('compliance.manage')
  async update(
    @Param('requestId', UuidParamPipe) requestId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(UpdateDsarRequestSchema)) body: UpdateDsarRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DsarDetail> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.dsar.update(access, requestId, expected, body, meta));
  }

  @Post(':requestId/wait-for-identity')
  @RequirePermission('compliance.manage')
  @HttpCode(200)
  async waitForIdentity(
    @Param('requestId', UuidParamPipe) requestId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DsarDetail> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.dsar.waitForIdentity(access, requestId, expected, meta));
  }

  @Post(':requestId/confirm-identity')
  @RequirePermission('compliance.manage')
  @HttpCode(200)
  async confirmIdentity(
    @Param('requestId', UuidParamPipe) requestId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(ConfirmDsarIdentitySchema)) body: ConfirmDsarIdentity,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DsarDetail> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.dsar.confirmIdentity(access, requestId, expected, body, meta));
  }

  /** AC2 access: everything held about the address as one JSON file; nothing is stored. */
  @Post(':requestId/export')
  @AllowRestrictedWorkspace()
  @RequirePermission('compliance.manage')
  @RequireRecentAuth()
  @HttpCode(200)
  async export(
    @Param('requestId', UuidParamPipe) requestId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const file = await this.dsar.exportData(access, requestId, meta);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(Buffer.from(file.body, 'utf8'), {
      type: 'application/json; charset=utf-8',
      disposition: `attachment; filename="${file.fileName}"`,
    });
  }

  /** AC2: completes an access request, or runs the erasure or the objection. */
  @Post(':requestId/complete')
  @RequirePermission('compliance.manage')
  @RequireRecentAuth()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(200)
  async complete(
    @Param('requestId', UuidParamPipe) requestId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DsarDetail> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.dsar.complete(access, requestId, expected, meta));
  }

  @Post(':requestId/reject')
  @RequirePermission('compliance.manage')
  @HttpCode(200)
  async reject(
    @Param('requestId', UuidParamPipe) requestId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(RejectDsarRequestSchema)) body: RejectDsarRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DsarDetail> {
    const expected = parseIfMatch(ifMatch);
    return withEtag(res, await this.dsar.reject(access, requestId, expected, body, meta));
  }
}

function withEtag(res: Response, detail: DsarDetail): DsarDetail {
  res.setHeader('ETag', formatEtag(detail.rowVersion));
  res.setHeader('Cache-Control', 'no-store');
  return detail;
}
