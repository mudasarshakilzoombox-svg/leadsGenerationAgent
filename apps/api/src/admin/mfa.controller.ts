import { Body, Controller, Get, Header, HttpCode, Post, Res } from '@nestjs/common';
import {
  type MfaCodeRequest,
  MfaCodeRequestSchema,
  type MfaSetup,
  type MfaStatus,
  type RecoveryCodes,
} from '@lga/contracts';
import {
  type ActiveSession,
  MfaService,
  type RequestMeta,
  SupportAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { Response } from 'express';
import { setSessionCookie } from '../auth/cookies.js';
import {
  AllowWithoutMfa,
  CurrentSession,
  Meta,
  RequireRecentAuth,
} from '../auth/request-context.js';
import { PlatformAdmin } from './platform-admin.guard.js';

/**
 * Two-step sign-in of Super Admins (SECURITY.md §3.1, ADR-0071). These routes need the role and an
 * allowed address, but not the check itself: they lead to it. Passing it replaces the session.
 */
@Controller('admin/mfa')
@PlatformAdmin()
export class MfaController {
  constructor(
    private readonly mfa: MfaService,
    private readonly support: SupportAccess,
  ) {}

  @Get()
  @AllowWithoutMfa()
  @Header('Cache-Control', 'no-store')
  status(@CurrentSession() session: ActiveSession): Promise<MfaStatus> {
    return this.mfa.status(session);
  }

  @Post('setup')
  @AllowWithoutMfa()
  @RequireRecentAuth()
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  setup(@CurrentSession() session: ActiveSession): Promise<MfaSetup> {
    return this.mfa.begin(session);
  }

  @Post('confirm')
  @AllowWithoutMfa()
  @RequireRecentAuth()
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async confirm(
    @Body(new ZodValidationPipe(MfaCodeRequestSchema)) body: MfaCodeRequest,
    @CurrentSession() session: ActiveSession,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<RecoveryCodes> {
    const passed = await this.mfa.confirm(session, body.code, meta);
    await this.support.follow(session.id, passed.session.id);
    setSessionCookie(res, passed.token);
    return { recoveryCodes: passed.recoveryCodes };
  }

  /** Also how a Super Admin confirms a change: a code counts like the password. */
  @Post('verify')
  @AllowWithoutMfa()
  @HttpCode(200)
  async verify(
    @Body(new ZodValidationPipe(MfaCodeRequestSchema)) body: MfaCodeRequest,
    @CurrentSession() session: ActiveSession,
    @Meta() meta: RequestMeta,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MfaStatus> {
    const passed = await this.mfa.verify(session, body.code, meta);
    await this.support.follow(session.id, passed.session.id);
    setSessionCookie(res, passed.token);
    return this.mfa.status(passed.session);
  }

  @Post('recovery-codes')
  @RequireRecentAuth()
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async renew(
    @CurrentSession() session: ActiveSession,
    @Meta() meta: RequestMeta,
  ): Promise<RecoveryCodes> {
    return { recoveryCodes: await this.mfa.renewRecoveryCodes(session, meta) };
  }
}
