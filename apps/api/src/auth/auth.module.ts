import { Module } from '@nestjs/common';
import { AdminController } from '../admin/admin.controller.js';
import { MfaController } from '../admin/mfa.controller.js';
import { AuditController } from '../audit/audit.controller.js';
import { PlatformAdminGuard } from '../admin/platform-admin.guard.js';
import { UnsubscribeController } from '../unsubscribe/unsubscribe.controller.js';
import { APP_GUARD } from '@nestjs/core';
import { BusinessProfilesController } from '../business-profiles/business-profiles.controller.js';
import { DashboardController } from '../dashboard/dashboard.controller.js';
import { IcpsController } from '../icps/icps.controller.js';
import { OnboardingController } from '../onboarding/onboarding.controller.js';
import {
  InvitationAcceptController,
  InvitationsController,
  MembersController,
  WorkspacesController,
} from '../workspaces/workspaces.controller.js';
import { AuthController } from './auth.controller.js';
import { OAuthController } from './oauth.controller.js';
import { ProfileController } from './profile.controller.js';
import { SessionGuard } from './session.guard.js';
import { TenantGuard } from './tenant.guard.js';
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
import { InboxController } from '../inbox/inbox.controller.js';
import { AnalyticsController } from '../analytics/analytics.controller.js';
import { MeetingsController } from '../meetings/meetings.controller.js';
import { NotificationsController } from '../notifications/notifications.controller.js';
import { ScoringController } from '../scoring/scoring.controller.js';
import {
  MailboxesController,
  SendingDomainsController,
} from '../mailboxes/mailboxes.controller.js';
import {
  MailboxOAuthCallbackController,
  MailboxOAuthStartController,
} from '../mailboxes/mailbox-oauth.controller.js';

/** HTTP surface for identity and workspaces. Business logic lives in @lga/core (ADR-0032). */
@Module({
  controllers: [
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
    InboxController,
    AnalyticsController,
    MeetingsController,
    NotificationsController,
    MailboxOAuthStartController,
    MailboxOAuthCallbackController,
    MailboxesController,
    SendingDomainsController,
    UnsubscribeController,
    AdminController,
    MfaController,
    AuditController,
  ],
  providers: [TenantGuard, PlatformAdminGuard, { provide: APP_GUARD, useClass: SessionGuard }],
})
export class AuthApiModule {}
