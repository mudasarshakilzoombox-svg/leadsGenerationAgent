import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  type CreditBalance,
  type CreditHistoryPage,
  type CreditHistoryQuery,
  CreditHistoryQuerySchema,
} from '@lga/contracts';
import { CreditQueries, type WorkspaceAccess, ZodValidationPipe } from '@lga/core';
import { CurrentAccess } from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';

/**
 * PRD BIL-03, ADR-0046: the credit balance (with the in-app notice level) and the credit ledger
 * history. Read-only for every member of the workspace; spending goes through CreditsService in
 * the modules that do the work.
 */
@Controller('workspaces/:workspaceId/billing/credits')
@UseGuards(TenantGuard)
export class CreditsController {
  constructor(private readonly credits: CreditQueries) {}

  @Get()
  balance(@CurrentAccess() access: WorkspaceAccess): Promise<CreditBalance> {
    return this.credits.balance(access);
  }

  @Get('history')
  history(
    @CurrentAccess() access: WorkspaceAccess,
    @Query(new ZodValidationPipe(CreditHistoryQuerySchema)) query: CreditHistoryQuery,
  ): Promise<CreditHistoryPage> {
    return this.credits.history(access, query);
  }
}
