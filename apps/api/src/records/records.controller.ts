import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Res,
  StreamableFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  type BulkRequest,
  BulkRequestSchema,
  type BulkResult,
  type CompanyDetail,
  type ContactDetail,
  type ContactExportRequest,
  ContactExportRequestSchema,
  type CreateCompanyRequest,
  CreateCompanyRequestSchema,
  type CreateContactRequest,
  CreateContactRequestSchema,
  type UpdateCompanyRequest,
  UpdateCompanyRequestSchema,
  type UpdateContactRequest,
  UpdateContactRequestSchema,
} from '@lga/contracts';
import {
  ContactExportService,
  formatEtag,
  parseIfMatch,
  RecordsService,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { Response } from 'express';
import { API_PREFIX } from '../api-prefix.js';
import {
  SupportWritable,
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
 * Records management (PRD DISC-05 AC3, DISC-06, ADR-0049): add and edit contacts and companies
 * (If-Match), bulk exclude / include / delete / restore (≤ 500 ids; delete and restore need
 * `contacts.delete`, checked in the service), and the contacts export (Owner/Admin, recent
 * re-auth). Reads are in DashboardController.
 */
@Controller('workspaces/:workspaceId')
@UseGuards(TenantGuard)
export class RecordsController {
  constructor(
    private readonly records: RecordsService,
    private readonly exports: ContactExportService,
  ) {}

  /** DISC-06 AC1: add one contact; the lawful basis is required. */
  @Post('contacts')
  @RequirePermission('contacts.edit')
  @UseInterceptors(IdempotencyInterceptor)
  async createContact(
    @Body(new ZodValidationPipe(CreateContactRequestSchema)) body: CreateContactRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ContactDetail> {
    const contact = await this.records.createContact(access, body, meta);
    res.location(`/${API_PREFIX}/workspaces/${access.workspaceId}/contacts/${contact.id}`);
    res.setHeader('ETag', formatEtag(contact.rowVersion));
    return contact;
  }

  /** DISC-06 AC1: edit fields (If-Match). Changes are audited by field name. */
  @Patch('contacts/:contactId')
  @SupportWritable()
  @RequirePermission('contacts.edit')
  async updateContact(
    @Param('contactId', UuidParamPipe) contactId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(UpdateContactRequestSchema)) body: UpdateContactRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ContactDetail> {
    const expected = parseIfMatch(ifMatch);
    const contact = await this.records.updateContact(access, contactId, expected, body, meta);
    res.setHeader('ETag', formatEtag(contact.rowVersion));
    return contact;
  }

  @Post('contacts/bulk')
  @RequirePermission('contacts.edit')
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(200)
  bulkContacts(
    @Body(new ZodValidationPipe(BulkRequestSchema)) body: BulkRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<BulkResult> {
    return this.records.bulkContacts(access, body, meta);
  }

  /**
   * The contacts matching the grid's filters as CSV (formula-escaped), streamed; no file is kept.
   * Owners and Admins, after a recent re-auth (403 REAUTH_REQUIRED otherwise), 10 per hour.
   */
  @Post('contacts/export')
  @AllowRestrictedWorkspace()
  @RequirePermission('contacts.export')
  @RequireRecentAuth()
  @HttpCode(200)
  async exportContacts(
    @Body(new ZodValidationPipe(ContactExportRequestSchema)) body: ContactExportRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const file = await this.exports.export(access, body, meta);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Export-Count', String(file.count));
    return new StreamableFile(file.stream, {
      type: 'text/csv; charset=utf-8',
      disposition: `attachment; filename="${file.fileName}"`,
    });
  }

  @Post('companies')
  @RequirePermission('contacts.edit')
  @UseInterceptors(IdempotencyInterceptor)
  async createCompany(
    @Body(new ZodValidationPipe(CreateCompanyRequestSchema)) body: CreateCompanyRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CompanyDetail> {
    const company = await this.records.createCompany(access, body, meta);
    res.location(`/${API_PREFIX}/workspaces/${access.workspaceId}/companies/${company.id}`);
    res.setHeader('ETag', formatEtag(company.rowVersion));
    return company;
  }

  @Patch('companies/:companyId')
  @SupportWritable()
  @RequirePermission('contacts.edit')
  async updateCompany(
    @Param('companyId', UuidParamPipe) companyId: string,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new ZodValidationPipe(UpdateCompanyRequestSchema)) body: UpdateCompanyRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CompanyDetail> {
    const expected = parseIfMatch(ifMatch);
    const company = await this.records.updateCompany(access, companyId, expected, body, meta);
    res.setHeader('ETag', formatEtag(company.rowVersion));
    return company;
  }

  @Post('companies/bulk')
  @RequirePermission('contacts.edit')
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(200)
  bulkCompanies(
    @Body(new ZodValidationPipe(BulkRequestSchema)) body: BulkRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<BulkResult> {
    return this.records.bulkCompanies(access, body, meta);
  }
}
