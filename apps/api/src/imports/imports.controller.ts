import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  type ImportBatch,
  type ImportPage,
  type ImportPreview,
  type ImportQuery,
  ImportQuerySchema,
  type ImportUploadResult,
  type StartImportRequest,
  StartImportRequestSchema,
  type UpdateImportMappingRequest,
  UpdateImportMappingRequestSchema,
} from '@lga/contracts';
import {
  ImportQueries,
  ImportService,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { Request, Response } from 'express';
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
import { singleFileUpload } from './csv-upload.js';

/**
 * PRD DISC-04 (ADR-0030, ADR-0048): upload a CSV (streamed, ≤ 20 MB / 50,000 rows), map its
 * columns with a 20-row preview, attest the lawful basis and start the import (202), follow its
 * progress, and download the error report. Uploading and starting create records, so both take
 * an Idempotency-Key and need a verified email.
 */
@Controller('workspaces/:workspaceId/imports')
@UseGuards(TenantGuard)
export class ImportsController {
  constructor(
    private readonly imports: ImportService,
    private readonly queries: ImportQueries,
  ) {}

  /** DISC-04 AC1: multipart upload (field `file`); returns the detected columns and a preview. */
  @Post()
  @RequirePermission('prospects.import')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  async upload(
    @Req() req: Request,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ImportUploadResult> {
    const file = await singleFileUpload(req);
    const result = await this.imports.upload(access, file, meta);
    res.location(`/${API_PREFIX}/workspaces/${access.workspaceId}/imports/${result.import.id}`);
    return result;
  }

  /** Started imports, newest first. */
  @Get()
  list(
    @CurrentAccess() access: WorkspaceAccess,
    @Query(new ZodValidationPipe(ImportQuerySchema)) query: ImportQuery,
  ): Promise<ImportPage> {
    return this.queries.list(access, query);
  }

  /** Progress, polled while the import runs. */
  @Get(':importId')
  async get(
    @Param('importId', UuidParamPipe) importId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ImportBatch> {
    res.setHeader('Cache-Control', 'no-store');
    return this.queries.get(access, importId);
  }

  /** The first 20 rows as uploaded (mapping step only). */
  @Get(':importId/preview')
  @RequirePermission('prospects.import')
  async preview(
    @Param('importId', UuidParamPipe) importId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ImportPreview> {
    res.setHeader('Cache-Control', 'no-store');
    return this.imports.preview(access, importId);
  }

  @Patch(':importId')
  @RequirePermission('prospects.import')
  updateMapping(
    @Param('importId', UuidParamPipe) importId: string,
    @Body(new ZodValidationPipe(UpdateImportMappingRequestSchema)) body: UpdateImportMappingRequest,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<ImportBatch> {
    return this.imports.updateMapping(access, importId, body.mapping);
  }

  /** DISC-04 AC2: the attestation is required; starts the import (202). */
  @Post(':importId/start')
  @RequirePermission('prospects.import')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  start(
    @Param('importId', UuidParamPipe) importId: string,
    @Body(new ZodValidationPipe(StartImportRequestSchema)) body: StartImportRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<ImportBatch> {
    return this.imports.start(access, importId, body, meta);
  }

  /** Discards an upload that was never started (its file is deleted). */
  @Delete(':importId')
  @RequirePermission('prospects.import')
  @HttpCode(204)
  async discard(
    @Param('importId', UuidParamPipe) importId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.imports.discard(access, importId, meta);
  }

  /**
   * DISC-04 AC3: the error report (row number and reason; cells formula-escaped), as a download
   * after a tenant-scoped lookup (ADR-0048: same-origin GET instead of a signed URL).
   */
  @Get(':importId/error-report')
  @RequirePermission('prospects.import')
  async errorReport(
    @Param('importId', UuidParamPipe) importId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const report = await this.imports.errorReport(access, importId);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(report.stream, {
      type: 'text/csv; charset=utf-8',
      disposition: `attachment; filename="${report.fileName}"`,
    });
  }
}
