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
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  type KillSwitch,
  KillSwitchListQuerySchema,
  type SetKillSwitchRequest,
  SetKillSwitchRequestSchema,
  type SetKillSwitchResult,
  type SetStandingRequest,
  SetStandingRequestSchema,
  type SetStandingResult,
} from '@lga/contracts';
import {
  type ActiveSession,
  KillSwitchAdmin,
  type RequestMeta,
  StandingAdmin,
  ZodValidationPipe,
} from '@lga/core';
import type { Response } from 'express';
import type { z } from 'zod';
import { CurrentSession, Meta, RequireRecentAuth, UuidParamPipe } from '../auth/request-context.js';
import { PlatformAdminGuard } from './platform-admin.guard.js';

/**
 * Super Admin kill switches and account standing (PRD SA-02, SA-03; ADR-0062). Denied in staging
 * and production until MFA (P6.1): there, operators use the worker CLI (`admin:kill-switch`,
 * `admin:standing`; infra/runbooks/kill-switches.md). Every change is audited with its reason.
 */
@Controller('admin')
@UseGuards(PlatformAdminGuard)
export class AdminController {
  constructor(
    private readonly switches: KillSwitchAdmin,
    private readonly standing: StandingAdmin,
  ) {}

  @Get('kill-switches')
  async list(
    @Query(new ZodValidationPipe(KillSwitchListQuerySchema))
    query: z.infer<typeof KillSwitchListQuerySchema>,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ data: KillSwitch[] }> {
    res.setHeader('Cache-Control', 'no-store');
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
}
