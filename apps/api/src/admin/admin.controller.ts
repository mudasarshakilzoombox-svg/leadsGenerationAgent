import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UseInterceptors,
} from '@nestjs/common';
import {
  type ActiveSupport,
  type AdjustCreditsRequest,
  AdjustCreditsRequestSchema,
  type AdjustCreditsResult,
  type AdminWorkspaceDetail,
  type AdminWorkspacePage,
  type AdminWorkspaceQuery,
  AdminWorkspaceQuerySchema,
  CUSTOM_LIMIT_KEYS,
  type CustomLimitKey,
  type KillSwitch,
  KillSwitchListQuerySchema,
  type PlatformAuditPage,
  type PlatformAuditQuery,
  PlatformAuditQuerySchema,
  type ReasonRequest,
  ReasonRequestSchema,
  SetCustomLimitRequestSchema,
  type SetKillSwitchRequest,
  SetKillSwitchRequestSchema,
  type SetKillSwitchResult,
  type SetStandingRequest,
  SetStandingRequestSchema,
  type SetStandingResult,
  type StartSupportRequest,
  StartSupportRequestSchema,
  type SupportSessionPage,
  type SupportSessionQuery,
  SupportSessionQuerySchema,
  type SupportWriteRequest,
  SupportWriteRequestSchema,
  type SystemHealth,
} from '@lga/contracts';
import {
  type ActiveSession,
  AuditQueries,
  CreditsService,
  DomainError,
  EntitlementService,
  KillSwitchAdmin,
  type RequestMeta,
  StandingAdmin,
  SupportAccess,
  SystemHealthService,
  WorkspaceDirectory,
  ZodValidationPipe,
} from '@lga/core';
import type { Response } from 'express';
import type { z } from 'zod';
import { clearSupportCookie, setSupportCookie } from '../auth/cookies.js';
import {
  CurrentSession,
  CurrentSupport,
  Meta,
  RequireRecentAuth,
  UuidParamPipe,
} from '../auth/request-context.js';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor.js';
import { PlatformAdmin } from './platform-admin.guard.js';

const limitKey = (value: string): CustomLimitKey => {
  if (!(CUSTOM_LIMIT_KEYS as readonly string[]).includes(value))
    throw new DomainError('NOT_FOUND', 'Not found.');
  return value as CustomLimitKey;
};

/**
 * The Super Admin console (PRD SA-01 to SA-06; ADR-0062, ADR-0071). Shows workspace names and
 * numbers, never contacts or messages: those need support access. Every change needs a reason and
 * a recent confirmation, and is written to the platform log and to the workspace's own log.
 */
@Controller('admin')
@PlatformAdmin()
export class AdminController {
  constructor(
    private readonly directory: WorkspaceDirectory,
    private readonly switches: KillSwitchAdmin,
    private readonly standing: StandingAdmin,
    private readonly credits: CreditsService,
    private readonly entitlements: EntitlementService,
    private readonly support: SupportAccess,
    private readonly health: SystemHealthService,
    private readonly audit: AuditQueries,
  ) {}

  // ------------------------------------------------------------------ workspaces (SA-01, SA-02)

  @Get('workspaces')
  @Header('Cache-Control', 'no-store')
  workspaces(
    @Query(new ZodValidationPipe(AdminWorkspaceQuerySchema)) query: AdminWorkspaceQuery,
  ): Promise<AdminWorkspacePage> {
    return this.directory.list(query);
  }

  @Get('workspaces/:targetWorkspaceId')
  @Header('Cache-Control', 'no-store')
  workspace(
    @Param('targetWorkspaceId', UuidParamPipe) workspaceId: string,
  ): Promise<AdminWorkspaceDetail> {
    return this.directory.get(workspaceId);
  }

  @Patch('workspaces/:targetWorkspaceId/standing')
  @RequireRecentAuth()
  setStanding(
    @Param('targetWorkspaceId', UuidParamPipe) workspaceId: string,
    @Body(new ZodValidationPipe(SetStandingRequestSchema)) body: SetStandingRequest,
    @CurrentSession() session: ActiveSession,
    @Meta() meta: RequestMeta,
  ): Promise<SetStandingResult> {
    return this.standing.set(
      { workspaceId, standing: body.standing, reason: body.reason, actorUserId: session.userId },
      meta,
    );
  }

  // --------------------------------------------------------------- credits and limits (SA-04)

  @Post('workspaces/:targetWorkspaceId/credits')
  @RequireRecentAuth()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(200)
  async adjustCredits(
    @Param('targetWorkspaceId', UuidParamPipe) workspaceId: string,
    @Headers('idempotency-key') idempotencyKey: string,
    @Body(new ZodValidationPipe(AdjustCreditsRequestSchema)) body: AdjustCreditsRequest,
    @CurrentSession() session: ActiveSession,
    @Meta() meta: RequestMeta,
  ): Promise<AdjustCreditsResult> {
    await this.credits.adjust(
      {
        workspaceId,
        credits: body.credits,
        reason: body.reason,
        expiresAt: body.expiresAt ? new Date(body.expiresAt) : undefined,
        idempotencyKey,
        actorUserId: session.userId,
      },
      meta,
    );
    const { availableMillicredits } = await this.credits.balance(workspaceId);
    return { creditsAvailable: Number(availableMillicredits) / 1000 };
  }

  @Put('workspaces/:targetWorkspaceId/limits/:key')
  @RequireRecentAuth()
  async setLimit(
    @Param('targetWorkspaceId', UuidParamPipe) workspaceId: string,
    @Param('key') key: string,
    @Body(new ZodValidationPipe(SetCustomLimitRequestSchema))
    body: z.output<typeof SetCustomLimitRequestSchema>,
    @CurrentSession() session: ActiveSession,
    @Meta() meta: RequestMeta,
  ): Promise<AdminWorkspaceDetail> {
    await this.entitlements.setCustomLimit(
      {
        workspaceId,
        key: limitKey(key),
        value: body.value,
        reason: body.reason,
        expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
        actorUserId: session.userId,
      },
      meta,
    );
    return this.directory.get(workspaceId);
  }

  @Post('workspaces/:targetWorkspaceId/limits/:key/end')
  @RequireRecentAuth()
  @HttpCode(200)
  async endLimit(
    @Param('targetWorkspaceId', UuidParamPipe) workspaceId: string,
    @Param('key') key: string,
    @Body(new ZodValidationPipe(ReasonRequestSchema)) body: ReasonRequest,
    @CurrentSession() session: ActiveSession,
    @Meta() meta: RequestMeta,
  ): Promise<AdminWorkspaceDetail> {
    await this.entitlements.clearCustomLimit(
      { workspaceId, key: limitKey(key), reason: body.reason, actorUserId: session.userId },
      meta,
    );
    return this.directory.get(workspaceId);
  }

  // ------------------------------------------------------------------- kill switches (SA-03)

  @Get('kill-switches')
  @Header('Cache-Control', 'no-store')
  async list(
    @Query(new ZodValidationPipe(KillSwitchListQuerySchema))
    query: z.infer<typeof KillSwitchListQuerySchema>,
  ): Promise<{ data: KillSwitch[] }> {
    return { data: await this.switches.list({ includeCleared: query.includeCleared }) };
  }

  @Post('kill-switches')
  @RequireRecentAuth()
  @HttpCode(200)
  set(
    @Body(new ZodValidationPipe(SetKillSwitchRequestSchema)) body: SetKillSwitchRequest,
    @CurrentSession() session: ActiveSession,
    @Meta() meta: RequestMeta,
  ): Promise<SetKillSwitchResult> {
    return this.switches.set(body, session.userId, meta);
  }

  @Delete('kill-switches/:killSwitchId')
  @RequireRecentAuth()
  @HttpCode(200)
  async clear(
    @Param('killSwitchId', UuidParamPipe) killSwitchId: string,
    @CurrentSession() session: ActiveSession,
    @Meta() meta: RequestMeta,
  ): Promise<{ killSwitch: KillSwitch }> {
    return { killSwitch: await this.switches.clear(killSwitchId, session.userId, meta) };
  }

  // ------------------------------------------------------------------- support access (SA-05)

  @Get('impersonations')
  @Header('Cache-Control', 'no-store')
  supportSessions(
    @Query(new ZodValidationPipe(SupportSessionQuerySchema)) query: SupportSessionQuery,
  ): Promise<SupportSessionPage> {
    return this.support.list(query);
  }

  @Post('impersonations')
  @RequireRecentAuth()
  @HttpCode(201)
  async startSupport(
    @Body(new ZodValidationPipe(StartSupportRequestSchema)) body: StartSupportRequest,
    @CurrentSession() session: ActiveSession,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ support: ActiveSupport; workspaceSlug: string }> {
    const { token, support, slug } = await this.support.start(session, body, meta);
    setSupportCookie(res, token);
    return { support, workspaceSlug: slug };
  }

  /** Typing the workspace name is the second confirmation, so no password is asked again. */
  @Post('impersonations/current/write')
  @HttpCode(200)
  async supportWrite(
    @Body(new ZodValidationPipe(SupportWriteRequestSchema)) body: SupportWriteRequest,
    @CurrentSession() session: ActiveSession,
    @CurrentSupport() support: ActiveSupport,
    @Meta() meta: RequestMeta,
  ): Promise<{ support: ActiveSupport }> {
    return {
      support: await this.support.enableWrite(support, body.workspaceName, session.userId, meta),
    };
  }

  @Delete('impersonations/current')
  @HttpCode(204)
  async leaveSupport(
    @CurrentSession() session: ActiveSession,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.support.endForSignIn(session.id, meta, 'ENDED');
    clearSupportCookie(res);
  }

  /** Any Super Admin can stop any support session. */
  @Delete('impersonations/:supportSessionId')
  @HttpCode(204)
  endSupport(
    @Param('supportSessionId', UuidParamPipe) id: string,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    return this.support.end(id, 'ENDED', meta);
  }

  // ---------------------------------------------------------- health and platform log (SA-06)

  @Get('system-health')
  @Header('Cache-Control', 'no-store')
  systemHealth(): Promise<SystemHealth> {
    return this.health.read();
  }

  @Get('audit-log')
  @Header('Cache-Control', 'no-store')
  auditLog(
    @Query(new ZodValidationPipe(PlatformAuditQuerySchema)) query: PlatformAuditQuery,
  ): Promise<PlatformAuditPage> {
    return this.audit.platform(query);
  }
}
