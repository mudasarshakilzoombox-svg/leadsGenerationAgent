import { Controller, Get, Header, Query, UseGuards } from '@nestjs/common';
import { type AuditLogPage, type AuditLogQuery, AuditLogQuerySchema } from '@lga/contracts';
import { AuditQueries, type WorkspaceAccess, ZodValidationPipe } from '@lga/core';
import { CurrentAccess, RequirePermission } from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';

/** Who did what in the workspace (PRD CMP-06, ADR-0071): Owners, Admins and Support. */
@Controller('workspaces/:workspaceId/audit-log')
@UseGuards(TenantGuard)
export class AuditController {
  constructor(private readonly audit: AuditQueries) {}

  @Get()
  @RequirePermission('audit.view')
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentAccess() access: WorkspaceAccess,
    @Query(new ZodValidationPipe(AuditLogQuerySchema)) query: AuditLogQuery,
  ): Promise<AuditLogPage> {
    return this.audit.workspace(access, query);
  }
}
