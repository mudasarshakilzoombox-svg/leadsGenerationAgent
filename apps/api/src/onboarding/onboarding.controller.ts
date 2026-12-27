import { Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import {
  type MilestoneKey,
  MilestoneKeySchema,
  OnboardingQuerySchema,
  type OnboardingState,
} from '@lga/contracts';
import {
  type ActiveSession,
  OnboardingQueries,
  OnboardingService,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { z } from 'zod';
import {
  CurrentAccess,
  CurrentSession,
  Meta,
  RequirePermission,
  SelfService,
} from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';

/**
 * PRD WS-08 (ADR-0043): the guided setup's derived state, one-time milestones and the Owner's
 * checklist dismissal. Reading is open to every member, including READ_ONLY.
 */
@Controller('workspaces/:workspaceId')
@UseGuards(TenantGuard)
export class OnboardingController {
  constructor(
    private readonly queries: OnboardingQueries,
    private readonly onboarding: OnboardingService,
  ) {}

  @Get('onboarding')
  state(
    @CurrentAccess() access: WorkspaceAccess,
    @CurrentSession() session: ActiveSession,
    @Query(new ZodValidationPipe(OnboardingQuerySchema))
    query: z.infer<typeof OnboardingQuerySchema>,
  ): Promise<OnboardingState> {
    return this.queries.state(
      access,
      { emailVerified: session.user.emailVerifiedAt !== null },
      query.profile,
    );
  }

  /** The caller saw a milestone card (shown once). Only ever touches the caller's own row. */
  @Post('milestones/:key/seen')
  @SelfService()
  @HttpCode(204)
  async seen(
    @Param('key', new ZodValidationPipe(MilestoneKeySchema)) key: MilestoneKey,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<void> {
    await this.onboarding.markSeen(access, key);
  }

  /** WS-08 AC2: the Owner hides the setup checklist for everyone. Audited. */
  @Post('onboarding/dismiss')
  @RequirePermission('onboarding.dismiss')
  @HttpCode(204)
  async dismiss(
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.onboarding.setDismissed(access, true, meta);
  }

  @Post('onboarding/restore')
  @RequirePermission('onboarding.dismiss')
  @HttpCode(204)
  async restore(
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<void> {
    await this.onboarding.setDismissed(access, false, meta);
  }
}
