import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import {
  type ChangePlan,
  ChangePlanSchema,
  type ChangePreview,
  type ChangeResult,
  type CheckoutState,
  type HostedPage,
  type PlanChoice,
  PlanChoiceSchema,
  type StartCheckout,
  StartCheckoutSchema,
  type SubscriptionState,
} from '@lga/contracts';
import {
  BillingQueries,
  BillingService,
  RateLimiter,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import {
  AllowRestrictedWorkspace,
  CurrentAccess,
  Meta,
  RequirePermission,
  RequireVerifiedEmail,
  UuidParamPipe,
} from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor.js';

/** The return page polls; every poll may ask the payment provider. */
const POLL_LIMIT = { scope: 'ws:billing-checkout', limit: 60, windowSeconds: 60 } as const;
const PREVIEW_LIMIT = { scope: 'ws:billing-preview', limit: 30, windowSeconds: 60 } as const;

/**
 * Plans, credit packs and payments (BIL-01, BIL-02, BIL-04, BIL-06; ADR-0069). Every member sees
 * the state; only the Owner (`billing.manage`) acts on it. All of it works in a read-only
 * workspace: subscribing is the way out of it.
 */
@Controller('workspaces/:workspaceId/billing')
@UseGuards(TenantGuard)
export class BillingController {
  constructor(
    private readonly billing: BillingService,
    private readonly queries: BillingQueries,
    private readonly limiter: RateLimiter,
  ) {}

  @Get('subscription')
  subscription(@CurrentAccess() access: WorkspaceAccess): Promise<SubscriptionState> {
    return this.queries.state(access.workspaceId);
  }

  @Post('checkout')
  @RequirePermission('billing.manage')
  @RequireVerifiedEmail()
  @AllowRestrictedWorkspace()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(200)
  checkout(
    @Body(new ZodValidationPipe(StartCheckoutSchema)) body: StartCheckout,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<HostedPage> {
    return this.billing.startCheckout(access, body, meta);
  }

  @Get('checkouts/:checkoutId')
  @RequirePermission('billing.manage')
  async checkoutState(
    @Param('checkoutId', UuidParamPipe) checkoutId: string,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<CheckoutState> {
    await this.limiter.consume(POLL_LIMIT, access.workspaceId);
    return this.queries.checkout(access, checkoutId);
  }

  @Post('change/preview')
  @RequirePermission('billing.manage')
  @AllowRestrictedWorkspace()
  @HttpCode(200)
  async preview(
    @Body(new ZodValidationPipe(PlanChoiceSchema)) body: PlanChoice,
    @CurrentAccess() access: WorkspaceAccess,
  ): Promise<ChangePreview> {
    await this.limiter.consume(PREVIEW_LIMIT, access.workspaceId);
    return this.billing.previewChange(access, body);
  }

  @Post('change')
  @RequirePermission('billing.manage')
  @RequireVerifiedEmail()
  @AllowRestrictedWorkspace()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(200)
  change(
    @Body(new ZodValidationPipe(ChangePlanSchema)) body: ChangePlan,
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<ChangeResult> {
    return this.billing.changePlan(access, body, meta);
  }

  /** "Keep my plan": undoes a planned change or a cancellation that has not taken effect. */
  @Delete('change')
  @RequirePermission('billing.manage')
  @AllowRestrictedWorkspace()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(200)
  undoChange(
    @CurrentAccess() access: WorkspaceAccess,
    @Meta() meta: RequestMeta,
  ): Promise<ChangeResult> {
    return this.billing.undoChange(access, meta);
  }

  @Post('portal')
  @RequirePermission('billing.manage')
  @AllowRestrictedWorkspace()
  @UseInterceptors(IdempotencyInterceptor)
  @HttpCode(200)
  portal(@CurrentAccess() access: WorkspaceAccess, @Meta() meta: RequestMeta): Promise<HostedPage> {
    return this.billing.openPortal(access, meta.requestId);
  }
}
