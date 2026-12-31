// The API's route table, read from Nest decorator metadata. One source for the route-security
// test (TM-01), the OpenAPI document and its drift test (ADR-0039).
import 'reflect-metadata';
import { RequestMethod, type Type } from '@nestjs/common';
import { AdminController } from '../admin/admin.controller.js';
import { MfaController } from '../admin/mfa.controller.js';
import { AuditController } from '../audit/audit.controller.js';
import { PlatformAdminGuard } from '../admin/platform-admin.guard.js';
import { UnsubscribeController } from '../unsubscribe/unsubscribe.controller.js';
import { AuthController } from '../auth/auth.controller.js';
import { OAuthController } from '../auth/oauth.controller.js';
import { ProfileController } from '../auth/profile.controller.js';
import {
  ADMIN_WITHOUT_MFA,
  ALLOW_RESTRICTED_WORKSPACE,
  IS_PUBLIC,
  REQUIRE_RECENT_AUTH,
  REQUIRE_VERIFIED_EMAIL,
  REQUIRED_PERMISSIONS,
  SELF_SERVICE,
  SUPPORT_ALLOWED,
  SUPPORT_WRITABLE,
} from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';
import { IdempotencyInterceptor } from '../common/idempotency.interceptor.js';
import { BusinessProfilesController } from '../business-profiles/business-profiles.controller.js';
import { DashboardController } from '../dashboard/dashboard.controller.js';
import { InboxController } from '../inbox/inbox.controller.js';
import { AnalyticsController } from '../analytics/analytics.controller.js';
import { MeetingsController } from '../meetings/meetings.controller.js';
import { NotificationsController } from '../notifications/notifications.controller.js';
import { IcpsController } from '../icps/icps.controller.js';
import { BillingController } from '../billing/billing.controller.js';
import { FakeStripeController } from '../billing/fake-stripe.controller.js';
import { StripeWebhookController } from '../webhooks/stripe-webhook.controller.js';
import { CreditsController } from '../billing/credits.controller.js';
import { DiscoveryController } from '../discovery/discovery.controller.js';
import { ImportsController } from '../imports/imports.controller.js';
import { CampaignsController } from '../campaigns/campaigns.controller.js';
import { DraftsController } from '../campaigns/drafts.controller.js';
import { LaunchController } from '../campaigns/launch.controller.js';
import { LeadListsController } from '../records/lead-lists.controller.js';
import { RecordsController } from '../records/records.controller.js';
import { IntegrationsController } from '../integrations/integrations.controller.js';
import {
  CountryPolicyController,
  SuppressionsController,
} from '../compliance/compliance.controller.js';
import { DsarController } from '../compliance/dsar.controller.js';
import { EnrichmentController } from '../enrichment/enrichment.controller.js';
import { ScoringController } from '../scoring/scoring.controller.js';
import {
  MailboxesController,
  SendingDomainsController,
} from '../mailboxes/mailboxes.controller.js';
import {
  MailboxOAuthCallbackController,
  MailboxOAuthStartController,
} from '../mailboxes/mailbox-oauth.controller.js';
import { OnboardingController } from '../onboarding/onboarding.controller.js';
import { HealthController } from '../health/health.controller.js';
import { SystemController } from '../system/system.controller.js';
import {
  InvitationAcceptController,
  InvitationsController,
  MembersController,
  WorkspacesController,
} from '../workspaces/workspaces.controller.js';

/** Every controller registered by the API. A new controller must be added here. */
export const CONTROLLERS: Type[] = [
  InboxController,
  AnalyticsController,
  MeetingsController,
  NotificationsController,
  AuthController,
  OAuthController,
  ProfileController,
  WorkspacesController,
  MembersController,
  InvitationsController,
  InvitationAcceptController,
  DashboardController,
  BusinessProfilesController,
  IcpsController,
  OnboardingController,
  IntegrationsController,
  CreditsController,
  BillingController,
  FakeStripeController,
  StripeWebhookController,
  DiscoveryController,
  ImportsController,
  RecordsController,
  LeadListsController,
  CampaignsController,
  DraftsController,
  LaunchController,
  EnrichmentController,
  SuppressionsController,
  CountryPolicyController,
  DsarController,
  ScoringController,
  MailboxOAuthStartController,
  MailboxOAuthCallbackController,
  MailboxesController,
  SendingDomainsController,
  HealthController,
  SystemController,
  UnsubscribeController,
  AdminController,
  MfaController,
  AuditController,
];

export interface ApiRoute {
  /** `METHOD path`, e.g. `PATCH workspaces/:workspaceId`. */
  key: string;
  method: string;
  /** Without the global prefix and without leading/trailing slashes. */
  path: string;
  /** Explicit `@HttpCode`, otherwise Nest's default (201 for POST, 200 otherwise). */
  status: number;
  isPublic: boolean;
  tenantGuarded: boolean;
  /** Behind PlatformAdminGuard (Super Admin console, ADR-0071). */
  platformAdmin: boolean;
  permissions: string[];
  selfService: boolean;
  declaresPermission: boolean;
  recentAuthSeconds: number | undefined;
  verifiedEmail: boolean;
  idempotent: boolean;
  allowRestricted: boolean;
  /** Support may use it in write mode (ADR-0071). */
  supportWritable: boolean;
  /** Works during support access although it is not a read (signing out). */
  supportAllowed: boolean;
  /** A console route that leads to the two-step check. */
  withoutMfa: boolean;
}

function meta<T>(key: string, target: object): T | undefined {
  return Reflect.getMetadata(key, target) as T | undefined;
}

export function apiRoutes(): ApiRoute[] {
  return CONTROLLERS.flatMap((controller) => {
    const base = String(meta<string>('path', controller) ?? '').replace(/^\/|\/$/g, '');
    const classGuards = meta<unknown[]>('__guards__', controller) ?? [];
    const classInterceptors = meta<unknown[]>('__interceptors__', controller) ?? [];
    return Object.getOwnPropertyNames(controller.prototype)
      .filter((name) => name !== 'constructor')
      .map((name) => (controller.prototype as unknown as Record<string, object>)[name]!)
      .filter((handler) => meta('path', handler) !== undefined)
      .map((handler): ApiRoute => {
        const method = RequestMethod[meta<number>('method', handler) ?? 0]!;
        const sub = String(meta<string>('path', handler)).replace(/^\/|\/$/g, '');
        const path = [base, sub].filter(Boolean).join('/');
        const guards = [...classGuards, ...(meta<unknown[]>('__guards__', handler) ?? [])];
        const interceptors = [
          ...classInterceptors,
          ...(meta<unknown[]>('__interceptors__', handler) ?? []),
        ];
        const permissions =
          meta<string[]>(REQUIRED_PERMISSIONS, handler) ??
          meta<string[]>(REQUIRED_PERMISSIONS, controller) ??
          [];
        const selfService = Boolean(meta(SELF_SERVICE, handler));
        return {
          key: `${method} ${path}`,
          method,
          path,
          status: meta<number>('__httpCode__', handler) ?? (method === 'POST' ? 201 : 200),
          isPublic: Boolean(meta(IS_PUBLIC, handler) ?? meta(IS_PUBLIC, controller)),
          tenantGuarded: guards.includes(TenantGuard),
          platformAdmin: guards.includes(PlatformAdminGuard),
          permissions,
          selfService,
          declaresPermission: permissions.length > 0 || selfService,
          recentAuthSeconds:
            meta<number>(REQUIRE_RECENT_AUTH, handler) ??
            meta<number>(REQUIRE_RECENT_AUTH, controller),
          verifiedEmail: Boolean(
            meta(REQUIRE_VERIFIED_EMAIL, handler) ?? meta(REQUIRE_VERIFIED_EMAIL, controller),
          ),
          idempotent: interceptors.includes(IdempotencyInterceptor),
          allowRestricted: Boolean(meta(ALLOW_RESTRICTED_WORKSPACE, handler)),
          supportWritable: Boolean(meta(SUPPORT_WRITABLE, handler)),
          supportAllowed: Boolean(meta(SUPPORT_ALLOWED, handler)),
          withoutMfa: Boolean(meta(ADMIN_WITHOUT_MFA, handler)),
        };
      });
  });
}
