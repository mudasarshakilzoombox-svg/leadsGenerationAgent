import {
  Body,
  Controller,
  HttpCode,
  Param,
  Post,
  Put,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  type ConnectionTestResult,
  type CreateConnectionRequest,
  CreateConnectionRequestSchema,
  type ProviderConnection,
  type RotateCredentialsRequest,
  RotateCredentialsRequestSchema,
} from '@lga/contracts';
import {
  ConnectionsService,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import {
  CurrentAccess,
  Meta,
  RequirePermission,
  RequireRecentAuth,
  UuidParamPipe,
} from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor.js';

/**
 * PRD DISC-01, ADR-0044: BYOK provider connections. Owners and Admins only
 * (`integrations.manage`). Keys are write-only: they are tested before they are stored and only
 * their last 4 characters are ever returned. The list is `GET integrations` (DashboardController).
 */
@Controller('workspaces/:workspaceId/integrations')
@UseGuards(TenantGuard)
export class IntegrationsController {
  constructor(private readonly connections: ConnectionsService) {}

  /** Test the key with the provider, then store it encrypted (DISC-01 AC1). */
  @Post()
  @RequirePermission('integrations.manage')
  @UseInterceptors(IdempotencyInterceptor)
  async create(
    @Body(new ZodValidationPipe(CreateConnectionRequestSchema)) body: CreateConnectionRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<ProviderConnection> {
    return this.connections.create(access, body, meta);
  }

  /** Re-test the stored key; the result is data (200), not an error, so the UI can show it. */
  @Post(':connectionId/test')
  @RequirePermission('integrations.manage')
  @HttpCode(200)
  async test(
    @Param('connectionId', UuidParamPipe) connectionId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<ConnectionTestResult> {
    return this.connections.test(access, connectionId, meta);
  }

  /** Replace the key (SECURITY §2: rotating API keys needs a recent password confirmation). */
  @Put(':connectionId/credentials')
  @RequirePermission('integrations.manage')
  @RequireRecentAuth()
  @UseInterceptors(IdempotencyInterceptor)
  async rotate(
    @Param('connectionId', UuidParamPipe) connectionId: string,
    @Body(new ZodValidationPipe(RotateCredentialsRequestSchema)) body: RotateCredentialsRequest,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<ProviderConnection> {
    return this.connections.rotate(access, connectionId, body, meta);
  }

  /** Revoke and destroy the stored key. Idempotent. */
  @Post(':connectionId/revoke')
  @RequirePermission('integrations.manage')
  @HttpCode(204)
  async revoke(
    @Param('connectionId', UuidParamPipe) connectionId: string,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.connections.revoke(access, connectionId, meta);
  }
}
