import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  type AcceptAttestationRequest,
  AcceptAttestationRequestSchema,
  type ComplianceAttestationKey,
  ComplianceAttestationKeySchema,
  type CountryCode,
  CountryCodeSchema,
  type CountryPolicyView,
  type CreateSuppressionRequest,
  CreateSuppressionRequestSchema,
  type CreateSuppressionResponse,
  type SetCountryOverrideRequest,
  SetCountryOverrideRequestSchema,
  SUPPRESSION_IMPORT_MAX_BYTES,
  type SuppressionImportQuery,
  SuppressionImportQuerySchema,
  type SuppressionImportResult,
  type SuppressionList,
  type SuppressionListQuery,
  SuppressionListQuerySchema,
} from '@lga/contracts';
import {
  CountryPolicyService,
  type RequestMeta,
  SuppressionService,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { Request, Response } from 'express';
import { CurrentAccess, Meta, RequirePermission, UuidParamPipe } from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';
import { singleFileUpload } from '../imports/csv-upload.js';

/**
 * PRD CMP-01 AC1 (ADR-0051): the workspace suppression list. Owners and Admins
 * (`compliance.manage`) view, search, add (one or a CSV) and remove entries; entries that record
 * an opt-out or a data request cannot be removed.
 */
@Controller('workspaces/:workspaceId/suppressions')
@UseGuards(TenantGuard)
export class SuppressionsController {
  constructor(private readonly suppressions: SuppressionService) {}

  @Get()
  @RequirePermission('compliance.manage')
  list(
    @CurrentAccess() access: WorkspaceAccess,
    @Query(new ZodValidationPipe(SuppressionListQuerySchema)) query: SuppressionListQuery,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuppressionList> {
    res.setHeader('Cache-Control', 'no-store');
    return this.suppressions.list(access, query);
  }

  /** 201 with the new entry, or 200 when the address or domain was already suppressed. */
  @Post()
  @RequirePermission('compliance.manage')
  async create(
    @Body(new ZodValidationPipe(CreateSuppressionRequestSchema)) body: CreateSuppressionRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CreateSuppressionResponse> {
    const result = await this.suppressions.create(access, body, meta);
    res.status(result.alreadySuppressed ? 200 : 201);
    return result;
  }

  /** Multipart upload (field `file`, ≤ 1 MB, ≤ 10,000 rows), processed in the request. */
  @Post('import')
  @HttpCode(200)
  @RequirePermission('compliance.manage')
  async import(
    @Req() req: Request,
    @Query(new ZodValidationPipe(SuppressionImportQuerySchema)) query: SuppressionImportQuery,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<SuppressionImportResult> {
    const file = await singleFileUpload(req, SUPPRESSION_IMPORT_MAX_BYTES);
    return this.suppressions.importCsv(access, file.stream, query.reason, meta);
  }

  @Delete(':suppressionId')
  @HttpCode(204)
  @RequirePermission('compliance.manage')
  async remove(
    @Param('suppressionId', UuidParamPipe) suppressionId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.suppressions.remove(access, suppressionId, meta);
  }
}

/**
 * PRD CMP-02 (ADR-0051): the recipient country policy. Owners and Admins see the launch
 * defaults, accept the workspace attestations and override single countries; every change
 * carries an accepted, versioned attestation and writes an audit row.
 */
@Controller('workspaces/:workspaceId/compliance/country-policy')
@UseGuards(TenantGuard)
export class CountryPolicyController {
  constructor(private readonly policy: CountryPolicyService) {}

  @Get()
  @RequirePermission('compliance.manage')
  view(
    @CurrentAccess() access: WorkspaceAccess,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CountryPolicyView> {
    res.setHeader('Cache-Control', 'no-store');
    return this.policy.view(access);
  }

  @Put('overrides/:country')
  @RequirePermission('compliance.manage')
  setOverride(
    @Param('country', new ZodValidationPipe(CountryCodeSchema)) country: CountryCode,
    @Body(new ZodValidationPipe(SetCountryOverrideRequestSchema)) body: SetCountryOverrideRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<CountryPolicyView> {
    return this.policy.setOverride(access, country, body, meta);
  }

  @Delete('overrides/:country')
  @RequirePermission('compliance.manage')
  clearOverride(
    @Param('country', new ZodValidationPipe(CountryCodeSchema)) country: CountryCode,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<CountryPolicyView> {
    return this.policy.clearOverride(access, country, meta);
  }

  @Post('attestations/:key')
  @HttpCode(200)
  @RequirePermission('compliance.manage')
  accept(
    @Param('key', new ZodValidationPipe(ComplianceAttestationKeySchema))
    key: ComplianceAttestationKey,
    @Body(new ZodValidationPipe(AcceptAttestationRequestSchema)) body: AcceptAttestationRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<CountryPolicyView> {
    return this.policy.acceptAttestation(access, key, body.textVersion, meta);
  }

  @Delete('attestations/:key')
  @RequirePermission('compliance.manage')
  revoke(
    @Param('key', new ZodValidationPipe(ComplianceAttestationKeySchema))
    key: ComplianceAttestationKey,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<CountryPolicyView> {
    return this.policy.revokeAttestation(access, key, meta);
  }
}
