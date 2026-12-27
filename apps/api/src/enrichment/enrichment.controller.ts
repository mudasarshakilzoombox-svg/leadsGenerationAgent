import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  type CompanyFacts,
  type CompanyIdsRequest,
  CompanyIdsRequestSchema,
  type ContactIdsRequest,
  ContactIdsRequestSchema,
  type CreateFactRequest,
  CreateFactRequestSchema,
  type EnrichmentRequestResult,
} from '@lga/contracts';
import {
  DomainError,
  EnrichmentService,
  ProspectsQueries,
  type RequestMeta,
  VerificationService,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { Response } from 'express';
import {
  CurrentAccess,
  Meta,
  RequirePermission,
  RequireVerifiedEmail,
  UuidParamPipe,
} from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor.js';

/** A single-record route answers 404 for an id this workspace does not have (TM-01). */
async function single(
  result: Promise<EnrichmentRequestResult>,
  label: 'Contact' | 'Company',
): Promise<EnrichmentRequestResult> {
  const r = await result;
  if (r.skipped[0]?.reason === 'NOT_FOUND')
    throw new DomainError('NOT_FOUND', `${label} not found.`);
  return r;
}

/**
 * Verification and enrichment (PRD ENR-01 to ENR-04 basic, ADR-0050). Every request marks the
 * records and returns 202 `{queued, alreadyFresh, skipped}`; the worker does the provider and AI
 * calls. Verification (1 credit) and homepage facts (2 credits) spend credits, so they need a
 * verified email. Finding emails and company enrichment use the customer's default data-provider key (0
 * credits) or ours when none is connected (credits per result found, ADR-0055), so they need a
 * verified email too.
 * All requests take an Idempotency-Key and are limited to 30 per minute per workspace.
 */
@Controller('workspaces/:workspaceId')
@UseGuards(TenantGuard)
export class EnrichmentController {
  constructor(
    private readonly verification: VerificationService,
    private readonly enrichment: EnrichmentService,
    private readonly queries: ProspectsQueries,
  ) {}

  /** ENR-02: verify these contacts' emails (1 credit each, free within 60 days of a check). */
  @Post('verifications')
  @RequirePermission('contacts.verify')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  verify(
    @Body(new ZodValidationPipe(ContactIdsRequestSchema)) body: ContactIdsRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<EnrichmentRequestResult> {
    return this.verification.request(access, body.contactIds, meta);
  }

  /** ENR-01: find missing emails (own data-provider key: 0 credits; ours: 1 per email found). */
  @Post('contacts/enrich')
  @RequirePermission('contacts.enrich')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  findEmails(
    @Body(new ZodValidationPipe(ContactIdsRequestSchema)) body: ContactIdsRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<EnrichmentRequestResult> {
    return this.enrichment.findEmails(access, body.contactIds, meta);
  }

  @Post('contacts/:contactId/enrich')
  @RequirePermission('contacts.enrich')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  findEmail(
    @Param('contactId', UuidParamPipe) contactId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<EnrichmentRequestResult> {
    return single(this.enrichment.findEmails(access, [contactId], meta), 'Contact');
  }

  /** ENR-03: fill missing firmographics (own key: 0 credits; ours: 1 when fields are filled). */
  @Post('companies/enrich')
  @RequirePermission('contacts.enrich')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  enrichCompanies(
    @Body(new ZodValidationPipe(CompanyIdsRequestSchema)) body: CompanyIdsRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<EnrichmentRequestResult> {
    return this.enrichment.enrichCompanies(access, body.companyIds, meta);
  }

  @Post('companies/:companyId/enrich')
  @RequirePermission('contacts.enrich')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  enrichCompany(
    @Param('companyId', UuidParamPipe) companyId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<EnrichmentRequestResult> {
    return single(this.enrichment.enrichCompanies(access, [companyId], meta), 'Company');
  }

  /** ENR-04 basic: homepage facts (2 credits per company, cached 90 days). */
  @Post('companies/research')
  @RequirePermission('contacts.enrich')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  researchCompanies(
    @Body(new ZodValidationPipe(CompanyIdsRequestSchema)) body: CompanyIdsRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<EnrichmentRequestResult> {
    return this.enrichment.research(access, body.companyIds, meta);
  }

  @Post('companies/:companyId/research')
  @RequirePermission('contacts.enrich')
  @RequireVerifiedEmail()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(202)
  researchCompany(
    @Param('companyId', UuidParamPipe) companyId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<EnrichmentRequestResult> {
    return single(this.enrichment.research(access, [companyId], meta), 'Company');
  }

  /** The company's homepage facts and research state (polled while research is pending). */
  @Get('companies/:companyId/facts')
  facts(
    @Param('companyId', UuidParamPipe) companyId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CompanyFacts> {
    res.setHeader('Cache-Control', 'no-store');
    return this.queries.companyFacts(access, companyId);
  }

  /** ENR-04 AC3: add a fact by hand, with its source link. */
  @Post('companies/:companyId/facts')
  @RequirePermission('contacts.edit')
  @UseInterceptors(IdempotencyInterceptor)
  addFact(
    @Param('companyId', UuidParamPipe) companyId: string,
    @Body(new ZodValidationPipe(CreateFactRequestSchema)) body: CreateFactRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<CompanyFacts> {
    return this.enrichment.addFact(access, companyId, body, meta);
  }

  /** ENR-04 AC3: remove a fact; it is never used in an email again. */
  @Delete('companies/:companyId/facts/:factId')
  @RequirePermission('contacts.edit')
  removeFact(
    @Param('companyId', UuidParamPipe) companyId: string,
    @Param('factId', UuidParamPipe) factId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<CompanyFacts> {
    return this.enrichment.removeFact(access, companyId, factId, meta);
  }
}
