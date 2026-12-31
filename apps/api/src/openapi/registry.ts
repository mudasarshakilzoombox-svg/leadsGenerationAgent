// What each route accepts and returns, using the shared contract schemas (03-api §1).
// Security facts (public, tenant, permission, recent auth, idempotency) come from the route
// table, not from here. test/openapi.test.ts fails when a route is missing from this map or
// an entry no longer matches a route.
import {
  ApprovePassingRequestSchema,
  ApprovePassingResultSchema,
  CampaignLeadRunStateSchema,
  QuickStartRequestSchema,
  QuickStartResultSchema,
  UpdateLeadRefillRequestSchema,
  ConfirmDsarIdentitySchema,
  CreateDsarRequestSchema,
  DsarDetailSchema,
  DsarExportSchema,
  DsarListQuerySchema,
  DsarListSchema,
  RejectDsarRequestSchema,
  UpdateDsarRequestSchema,
  ApprovalPageSchema,
  ApprovalQuerySchema,
  BulkApproveRequestSchema,
  BulkApproveResultSchema,
  DraftDetailSchema,
  DraftPageSchema,
  DraftQuerySchema,
  DraftSummarySchema,
  EditDraftRequestSchema,
  GenerateDraftsRequestSchema,
  GenerateDraftsResultSchema,
  LaunchChecksSchema,
  LaunchResultSchema,
  KillSwitchListQuerySchema,
  KillSwitchSchema,
  SetKillSwitchRequestSchema,
  SetKillSwitchResultSchema,
  SetStandingRequestSchema,
  SetStandingResultSchema,
  StopEnrollmentsRequestSchema,
  StopEnrollmentsResultSchema,
  RegenerateDraftRequestSchema,
  RejectLaunchRequestSchema,
  ConnectSmtpImapRequestSchema,
  MailboxListSchema,
  MailboxOAuthProvidersSchema,
  MailboxOAuthStartQuerySchema,
  MailboxSchema,
  MailboxTestResultSchema,
  ReplaceMailboxCredentialsRequestSchema,
  SendingDomainListSchema,
  SendingDomainSchema,
  UpdateMailboxSettingsRequestSchema,
  UpdateSendingDomainRequestSchema,
  OverrideClassificationRequestSchema,
  TaskSchema,
  UpdateTaskRequestSchema,
  DisqualifyLeadRequestSchema,
  IcpScoringSchema,
  LeadScoreCardSchema,
  RescoreLeadsRequestSchema,
  TierOverrideRequestSchema,
  AcceptAttestationRequestSchema,
  CountryPolicyViewSchema,
  CreateSuppressionRequestSchema,
  CreateSuppressionResponseSchema,
  SetCountryOverrideRequestSchema,
  SuppressionImportQuerySchema,
  SuppressionImportResultSchema,
  SuppressionListQuerySchema,
  SuppressionListSchema,
  AcceptedResponseSchema,
  ImportBatchSchema,
  ImportPageSchema,
  ImportPreviewSchema,
  ImportQuerySchema,
  ImportUploadResultSchema,
  StartImportRequestSchema,
  UpdateImportMappingRequestSchema,
  CreateDiscoveryRunRequestSchema,
  DiscoveryRunPageSchema,
  DiscoveryRunQuerySchema,
  DiscoveryRunSchema,
  StartDiscoveryRunRequestSchema,
  UpdateDiscoveryRunRequestSchema,
  AnalyticsSchema,
  CampaignReportSchema,
  CampaignResultsExportRequestSchema,
  DeliverabilitySchema,
  FullExportRequestSchema,
  UsageSchema,
  AuthIdentitiesResponseSchema,
  BillingSchema,
  ChangePlanSchema,
  ChangePreviewSchema,
  ChangeResultSchema,
  CheckoutStateSchema,
  HostedPageSchema,
  PlanChoiceSchema,
  StartCheckoutSchema,
  SubscriptionStateSchema,
  CampaignDetailSchema,
  CampaignItemSchema,
  CampaignQuerySchema,
  ChangeEmailRequestSchema,
  ChangeMemberRoleRequestSchema,
  ChangePasswordRequestSchema,
  AddListMembersRequestSchema,
  AddListMembersResultSchema,
  BulkRequestSchema,
  BulkResultSchema,
  CompanyDetailSchema,
  CompanyItemSchema,
  CompanyListQuerySchema,
  ContactExportRequestSchema,
  CreateCompanyRequestSchema,
  CreateContactRequestSchema,
  CreateLeadListRequestSchema,
  LeadListSchema,
  RemoveListMembersRequestSchema,
  UpdateCompanyRequestSchema,
  UpdateContactRequestSchema,
  UpdateLeadListRequestSchema,
  ContactDetailSchema,
  ContactItemSchema,
  ContactListQuerySchema,
  ConversationDetailSchema,
  ConversationItemSchema,
  ConversationQuerySchema,
  ConversationDetailQuerySchema,
  AssignConversationRequestSchema,
  BookingLinksSchema,
  PendingReplySchema,
  RequestSuggestionSchema,
  SendReplyRequestSchema,
  SetBookingLinkRequestSchema,
  SuggestionStateSchema,
  UnreadCountSchema,
  UpdateConversationRequestSchema,
  CreateInvitationRequestSchema,
  CreateWorkspaceRequestSchema,
  DeleteWorkspaceRequestSchema,
  EmailOnlyRequestSchema,
  HealthReportSchema,
  IcpOverviewSchema,
  IntegrationsSchema,
  CreditBalanceSchema,
  CreditHistoryPageSchema,
  CreditHistoryQuerySchema,
  InvitationLookupSchema,
  InvitationSummarySchema,
  LeadItemSchema,
  LeadListDetailSchema,
  LeadListItemSchema,
  LeadQuerySchema,
  ListResponse,
  LivenessSchema,
  LoginRequestSchema,
  MeResponseSchema,
  MeetingItemSchema,
  MeetingQuerySchema,
  CreateMeetingRequestSchema,
  MeetingFormQuerySchema,
  MeetingFormSchema,
  UpdateMeetingRequestSchema,
  NotificationPageSchema,
  NotificationPreferencesSchema,
  NotificationQuerySchema,
  UpdateNotificationPreferencesSchema,
  MemberSummarySchema,
  MembershipSummarySchema,
  OAuthLinkRequestSchema,
  OAuthPendingLinkSchema,
  OAuthProvidersResponseSchema,
  OAuthStartQuerySchema,
  OverviewQuerySchema,
  OverviewSchema,
  Page,
  PasswordResetRequestSchema,
  ProjectFilterSchema,
  ProjectsSchema,
  RangeQuerySchema,
  ReauthenticateRequestSchema,
  SentItemSchema,
  SentQuerySchema,
  SequencesSchema,
  SessionSummarySchema,
  SignupRequestSchema,
  SystemInfoSchema,
  TokenRequestSchema,
  TransferOwnershipRequestSchema,
  UpdateProfileRequestSchema,
  UpdateWorkspaceRequestSchema,
  UserSummarySchema,
  WorkspaceDetailSchema,
  WorkspaceSummarySchema,
  AnalysisRunSchema,
  AnalyzeBusinessProfileRequestSchema,
  BusinessProfileDetailSchema,
  CreateBusinessProfileRequestSchema,
  CreateBusinessProfileResponseSchema,
  UpdateBusinessProfileRequestSchema,
  BusinessProfileListQuerySchema,
  BusinessProfileListSchema,
  CreateOfferingRequestSchema,
  OfferingSummarySchema,
  ReorderOfferingsRequestSchema,
  UpdateOfferingRequestSchema,
  GenerateIcpsRequestSchema,
  IcpCompareSchema,
  IcpDetailSchema,
  IcpGenerationSchema,
  IcpVersionsSchema,
  ProfileIcpsSchema,
  UpdateIcpRequestSchema,
  OnboardingQuerySchema,
  OnboardingStateSchema,
  ConnectionTestResultSchema,
  CreateConnectionRequestSchema,
  DataSourceInfoSchema,
  ProviderConnectionSchema,
  RotateCredentialsRequestSchema,
  CompanyFactsSchema,
  CompanyIdsRequestSchema,
  ContactIdsRequestSchema,
  CreateFactRequestSchema,
  EnrichmentRequestResultSchema,
} from '@lga/contracts';
import {
  CampaignEnrollmentPageSchema,
  CampaignEnrollmentQuerySchema,
  CampaignSetupSchema,
  CreateCampaignRequestSchema,
  EnrollmentPreviewSchema,
  EnrollmentRequestSchema,
  EnrollmentResultSchema,
  RemoveEnrollmentsRequestSchema,
  ReplaceSequenceRequestSchema,
  UpdateCampaignRequestSchema,
} from '@lga/contracts';
import {
  ActiveSupportSchema,
  AdjustCreditsRequestSchema,
  AdjustCreditsResultSchema,
  AdminWorkspaceDetailSchema,
  AdminWorkspacePageSchema,
  AdminWorkspaceQuerySchema,
  AuditLogPageSchema,
  AuditLogQuerySchema,
  MfaCodeRequestSchema,
  MfaSetupSchema,
  MfaStatusSchema,
  PlatformAuditPageSchema,
  PlatformAuditQuerySchema,
  ReasonRequestSchema,
  RecoveryCodesSchema,
  SetCustomLimitRequestSchema,
  StartSupportRequestSchema,
  SupportSessionPageSchema,
  SupportSessionQuerySchema,
  SupportWriteRequestSchema,
  SystemHealthSchema,
} from '@lga/contracts';
import { z } from 'zod';

export type Tag =
  | 'Auth'
  | 'Sign-in providers'
  | 'Profile'
  | 'Workspaces'
  | 'Members'
  | 'Invitations'
  | 'Meetings'
  | 'Analytics'
  | 'Notifications'
  | 'Dashboard'
  | 'Business profiles'
  | 'ICPs'
  | 'Onboarding'
  | 'Integrations'
  | 'Credits'
  | 'Billing'
  | 'Discovery'
  | 'Imports'
  | 'Records'
  | 'Enrichment'
  | 'Compliance'
  | 'Scoring'
  | 'Mailboxes'
  | 'Campaigns'
  | 'Drafts'
  | 'Inbox'
  | 'Admin'
  | 'System';

export interface RouteDoc {
  summary: string;
  tag: Tag;
  query?: z.ZodObject;
  body?: z.ZodType;
  /** Success body. Omitted for 204s; `redirect`, `html` and `csv` describe non-JSON answers. */
  response?: z.ZodType | 'redirect' | 'html' | 'csv';
  /** The body is one file in a multipart/form-data part named `file` (CSV import). */
  multipartFile?: boolean;
  /** Version-checked update: GET returns an ETag, this route requires If-Match (03-api §7). */
  ifMatch?: boolean;
  /** Served without the /api/v1 prefix. */
  unversioned?: boolean;
}

const UserEnvelope = z.object({ user: UserSummarySchema });
const RemovedCountSchema = z.object({ removed: z.number().int() });

export const ROUTE_DOCS: Record<string, RouteDoc> = {
  // ---- Auth (AUTH-01..05)
  'POST auth/signup': {
    tag: 'Auth',
    summary: 'Create an account and send the verification email',
    body: SignupRequestSchema,
    response: AcceptedResponseSchema,
  },
  'POST auth/verify-email': {
    tag: 'Auth',
    summary: 'Verify the email address with the emailed token and sign in',
    body: TokenRequestSchema,
    response: UserEnvelope,
  },
  'POST auth/verify-email/resend': {
    tag: 'Auth',
    summary: 'Send a new verification email',
    body: EmailOnlyRequestSchema,
    response: AcceptedResponseSchema,
  },
  'POST auth/login': {
    tag: 'Auth',
    summary: 'Sign in with email and password',
    body: LoginRequestSchema,
    response: UserEnvelope,
  },
  'POST auth/logout': { tag: 'Auth', summary: 'Sign out of this session' },
  'POST auth/password/forgot': {
    tag: 'Auth',
    summary: 'Send a password reset email',
    body: EmailOnlyRequestSchema,
    response: AcceptedResponseSchema,
  },
  'POST auth/password/reset': {
    tag: 'Auth',
    summary: 'Set a new password with the emailed token',
    body: PasswordResetRequestSchema,
  },
  'POST auth/reauthenticate': {
    tag: 'Auth',
    summary: 'Confirm the password before a sensitive action (step-up)',
    body: ReauthenticateRequestSchema,
  },
  'GET auth/me': {
    tag: 'Auth',
    summary: 'The signed-in user and their workspaces',
    response: MeResponseSchema,
  },
  'GET auth/sessions': {
    tag: 'Auth',
    summary: 'Active sessions of the signed-in user',
    response: z.object({ data: z.array(SessionSummarySchema), nextCursor: z.null() }),
  },
  'DELETE auth/sessions/:sessionId': { tag: 'Auth', summary: 'Sign out one session' },
  'POST auth/sessions/revoke-others': { tag: 'Auth', summary: 'Sign out every other session' },

  // ---- Google / Microsoft sign-in (AUTH-03)
  'GET auth/providers': {
    tag: 'Sign-in providers',
    summary: 'Enabled sign-in providers',
    response: OAuthProvidersResponseSchema,
  },
  'GET auth/oauth/:provider/start': {
    tag: 'Sign-in providers',
    summary: 'Start an OIDC sign-in (redirects to the provider)',
    query: OAuthStartQuerySchema,
    response: 'redirect',
  },
  'GET auth/oauth/:provider/callback': {
    tag: 'Sign-in providers',
    summary: 'Provider callback (redirects back into the app)',
    response: 'redirect',
  },
  'GET auth/oauth/link': {
    tag: 'Sign-in providers',
    summary: 'The pending account link waiting for a password',
    response: OAuthPendingLinkSchema,
  },
  'POST auth/oauth/link': {
    tag: 'Sign-in providers',
    summary: 'Link the provider identity after confirming the account password',
    body: OAuthLinkRequestSchema,
    response: z.object({ user: UserSummarySchema, next: z.string().nullable() }),
  },
  'POST auth/oauth/link/confirm': {
    tag: 'Sign-in providers',
    summary: 'Link the provider identity with the emailed confirmation token',
    body: TokenRequestSchema,
    response: UserEnvelope,
  },
  'GET auth/oauth/fake/:provider': {
    tag: 'Sign-in providers',
    summary: 'Fake identity provider sign-in page (fake mode only)',
    response: 'html',
  },
  'GET auth/oauth/fake/:provider/authorize': {
    tag: 'Sign-in providers',
    summary: 'Fake identity provider authorize step (fake mode only)',
    response: 'redirect',
  },

  // ---- Profile (AUTH-06)
  'PATCH auth/me': {
    tag: 'Profile',
    summary: 'Update name and time zone',
    body: UpdateProfileRequestSchema,
  },
  'POST auth/password/change': {
    tag: 'Profile',
    summary: 'Change the password (signs out other sessions)',
    body: ChangePasswordRequestSchema,
  },
  'POST auth/email/change': {
    tag: 'Profile',
    summary: 'Start an email change (link sent to the new address)',
    body: ChangeEmailRequestSchema,
    response: AcceptedResponseSchema,
  },
  'POST auth/email/confirm': {
    tag: 'Profile',
    summary: 'Confirm an email change with the emailed token',
    body: TokenRequestSchema,
  },
  'POST auth/email/revert': {
    tag: 'Profile',
    summary: 'Undo an email change from the old address',
    body: TokenRequestSchema,
  },
  'GET auth/identities': {
    tag: 'Profile',
    summary: 'Connected Google / Microsoft sign-in methods',
    response: AuthIdentitiesResponseSchema,
  },
  'DELETE auth/identities/:identityId': {
    tag: 'Profile',
    summary: 'Disconnect a sign-in method (never the last one)',
  },

  // ---- Workspaces (WS-01, WS-06, WS-07)
  'POST workspaces': {
    tag: 'Workspaces',
    summary: 'Create a workspace (the creator becomes Owner, trial starts)',
    body: CreateWorkspaceRequestSchema,
    response: WorkspaceSummarySchema,
  },
  'GET workspaces': {
    tag: 'Workspaces',
    summary: 'Workspaces the user belongs to',
    response: ListResponse(MembershipSummarySchema),
  },
  'GET workspaces/:workspaceId': {
    tag: 'Workspaces',
    summary: 'Workspace details and settings (sends an ETag)',
    response: WorkspaceDetailSchema,
  },
  'PATCH workspaces/:workspaceId': {
    tag: 'Workspaces',
    summary: 'Update workspace settings',
    body: UpdateWorkspaceRequestSchema,
    response: WorkspaceDetailSchema,
    ifMatch: true,
  },
  'DELETE workspaces/:workspaceId': {
    tag: 'Workspaces',
    summary: 'Schedule the workspace for deletion (30-day restore window)',
    body: DeleteWorkspaceRequestSchema,
    response: WorkspaceDetailSchema,
  },
  'POST workspaces/:workspaceId/restore': {
    tag: 'Workspaces',
    summary: 'Restore a workspace scheduled for deletion',
    response: WorkspaceDetailSchema,
  },

  // ---- Members (WS-04, WS-05)
  'GET workspaces/:workspaceId/members': {
    tag: 'Members',
    summary: 'Members of the workspace',
    response: ListResponse(MemberSummarySchema),
  },
  'PATCH workspaces/:workspaceId/members/:memberId': {
    tag: 'Members',
    summary: "Change a member's role",
    body: ChangeMemberRoleRequestSchema,
    response: MemberSummarySchema,
  },
  'DELETE workspaces/:workspaceId/members/:memberId': {
    tag: 'Members',
    summary: 'Remove a member, or leave the workspace',
  },
  'POST workspaces/:workspaceId/transfer-ownership': {
    tag: 'Members',
    summary: 'Transfer ownership to an Admin',
    body: TransferOwnershipRequestSchema,
  },

  // ---- Invitations (WS-03)
  'GET workspaces/:workspaceId/invitations': {
    tag: 'Invitations',
    summary: 'Pending invitations',
    response: ListResponse(InvitationSummarySchema),
  },
  'POST workspaces/:workspaceId/invitations': {
    tag: 'Invitations',
    summary: 'Invite someone by email',
    body: CreateInvitationRequestSchema,
    response: InvitationSummarySchema,
  },
  'POST workspaces/:workspaceId/invitations/:invitationId/resend': {
    tag: 'Invitations',
    summary: 'Resend an invitation email',
    response: InvitationSummarySchema,
  },
  'DELETE workspaces/:workspaceId/invitations/:invitationId': {
    tag: 'Invitations',
    summary: 'Revoke an invitation',
  },
  'GET invitations/lookup': {
    tag: 'Invitations',
    summary: 'What an invitation link is for (masked email)',
    query: z.object({ token: z.string() }),
    response: InvitationLookupSchema,
  },
  'POST invitations/accept': {
    tag: 'Invitations',
    summary: 'Accept an invitation',
    body: TokenRequestSchema,
    response: MembershipSummarySchema,
  },

  // ---- Dashboard read models (ADR-0035, ADR-0036)
  'GET workspaces/:workspaceId/overview': {
    tag: 'Dashboard',
    summary: 'Performance overview',
    query: OverviewQuerySchema,
    response: OverviewSchema,
  },
  'GET workspaces/:workspaceId/projects': {
    tag: 'Dashboard',
    summary: 'Projects (business profiles) with their campaigns',
    response: ProjectsSchema,
  },
  'GET workspaces/:workspaceId/sent': {
    tag: 'Dashboard',
    summary: 'Sent messages',
    query: SentQuerySchema,
    response: Page(SentItemSchema),
  },
  'GET workspaces/:workspaceId/sequences': {
    tag: 'Dashboard',
    summary: 'Email sequences per campaign',
    query: ProjectFilterSchema,
    response: SequencesSchema,
  },
  // ---- Reports and exports (ANA-01 to ANA-04, ANA-08, ADR-0068)
  'GET workspaces/:workspaceId/analytics': {
    tag: 'Analytics',
    summary: 'Key figures, campaigns, mailboxes and credits for a date range',
    query: RangeQuerySchema,
    response: AnalyticsSchema,
  },
  'GET workspaces/:workspaceId/analytics/deliverability': {
    tag: 'Analytics',
    summary: 'Bounces per mailbox and sending domain, DNS records and pauses',
    query: RangeQuerySchema,
    response: DeliverabilitySchema,
  },
  'GET workspaces/:workspaceId/analytics/usage': {
    tag: 'Analytics',
    summary: 'Credits used by type, and use against the plan',
    query: RangeQuerySchema,
    response: UsageSchema,
  },
  'GET workspaces/:workspaceId/analytics/campaigns/:campaignId': {
    tag: 'Analytics',
    summary: 'One campaign overall, per day, per step and per mailbox',
    query: RangeQuerySchema,
    response: CampaignReportSchema,
  },
  'POST workspaces/:workspaceId/exports/leads': {
    tag: 'Analytics',
    summary: 'Export all leads as CSV (Owner/Admin, recent re-auth, 10 per hour)',
    body: FullExportRequestSchema,
    response: 'csv',
  },
  'POST workspaces/:workspaceId/exports/campaign-results': {
    tag: 'Analytics',
    summary: 'Export campaign results as CSV (Owner/Admin, recent re-auth, 10 per hour)',
    body: CampaignResultsExportRequestSchema,
    response: 'csv',
  },
  'POST workspaces/:workspaceId/exports/meetings': {
    tag: 'Analytics',
    summary: 'Export all meetings as CSV (Owner/Admin, recent re-auth, 10 per hour)',
    body: FullExportRequestSchema,
    response: 'csv',
  },
  'GET workspaces/:workspaceId/leads': {
    tag: 'Dashboard',
    summary: 'Leads',
    query: LeadQuerySchema,
    response: Page(LeadItemSchema),
  },
  'GET workspaces/:workspaceId/companies': {
    tag: 'Dashboard',
    summary: 'Companies',
    query: CompanyListQuerySchema,
    response: Page(CompanyItemSchema),
  },
  'GET workspaces/:workspaceId/companies/:companyId': {
    tag: 'Dashboard',
    summary: 'One company',
    response: CompanyDetailSchema,
  },
  'GET workspaces/:workspaceId/contacts': {
    tag: 'Dashboard',
    summary: 'Contacts',
    query: ContactListQuerySchema,
    response: Page(ContactItemSchema),
  },
  'GET workspaces/:workspaceId/contacts/:contactId': {
    tag: 'Dashboard',
    summary: 'One contact',
    response: ContactDetailSchema,
  },
  'GET workspaces/:workspaceId/lead-lists': {
    tag: 'Dashboard',
    summary: 'Lead lists',
    response: ListResponse(LeadListItemSchema),
  },
  'GET workspaces/:workspaceId/lead-lists/:listId': {
    tag: 'Dashboard',
    summary: 'One lead list',
    response: LeadListDetailSchema,
  },
  // ---- Business profiles and website analysis (BIZ-01..03)
  'POST workspaces/:workspaceId/business-profiles': {
    tag: 'Business profiles',
    summary:
      'Add a business by its website and start the analysis (202), or enter it manually (201)',
    body: CreateBusinessProfileRequestSchema,
    response: CreateBusinessProfileResponseSchema,
  },
  'GET workspaces/:workspaceId/business-profiles': {
    tag: 'Business profiles',
    summary: 'Businesses in the workspace (active or archived) and the plan usage',
    query: BusinessProfileListQuerySchema,
    response: BusinessProfileListSchema,
  },
  'POST workspaces/:workspaceId/business-profiles/:profileId/archive': {
    tag: 'Business profiles',
    summary: 'Archive a business: read-only, frees a plan slot',
    response: BusinessProfileDetailSchema,
    ifMatch: true,
  },
  'POST workspaces/:workspaceId/business-profiles/:profileId/unarchive': {
    tag: 'Business profiles',
    summary: 'Restore an archived business (takes a plan slot)',
    response: BusinessProfileDetailSchema,
    ifMatch: true,
  },
  'POST workspaces/:workspaceId/business-profiles/:profileId/offerings': {
    tag: 'Business profiles',
    summary: 'Add an offering',
    body: CreateOfferingRequestSchema,
    response: OfferingSummarySchema,
  },
  'PATCH workspaces/:workspaceId/business-profiles/:profileId/offerings/:offeringId': {
    tag: 'Business profiles',
    summary: 'Edit, archive or restore an offering',
    body: UpdateOfferingRequestSchema,
    response: OfferingSummarySchema,
  },
  'PUT workspaces/:workspaceId/business-profiles/:profileId/offerings/order': {
    tag: 'Business profiles',
    summary: 'Set the order of the active offerings',
    body: ReorderOfferingsRequestSchema,
    response: z.object({ data: z.array(OfferingSummarySchema) }),
  },
  'GET workspaces/:workspaceId/business-profiles/:profileId': {
    tag: 'Business profiles',
    summary: 'Business profile for review, with offerings and the latest analysis (sends an ETag)',
    response: BusinessProfileDetailSchema,
  },
  'PATCH workspaces/:workspaceId/business-profiles/:profileId': {
    tag: 'Business profiles',
    summary: 'Edit reviewed fields; each changed field is kept on re-analysis',
    body: UpdateBusinessProfileRequestSchema,
    response: BusinessProfileDetailSchema,
    ifMatch: true,
  },
  'POST workspaces/:workspaceId/business-profiles/:profileId/analyze': {
    tag: 'Business profiles',
    summary:
      'Re-analyse the website, or analyse pasted text (first analysis free, then 20 credits)',
    body: AnalyzeBusinessProfileRequestSchema,
    response: AnalysisRunSchema,
  },
  'POST workspaces/:workspaceId/business-profiles/:profileId/confirm': {
    tag: 'Business profiles',
    summary: 'Confirm the reviewed profile ("Looks right")',
    response: BusinessProfileDetailSchema,
  },
  'GET workspaces/:workspaceId/analysis-runs/:runId': {
    tag: 'Business profiles',
    summary: 'Website analysis progress: status, step and page counts',
    response: AnalysisRunSchema,
  },
  // ---- ICP Strategist (ICP-01..03)
  'GET workspaces/:workspaceId/business-profiles/:profileId/icps': {
    tag: 'ICPs',
    summary: 'ICPs of a business (newest version of each), the latest generation and its cost',
    response: ProfileIcpsSchema,
  },
  'POST workspaces/:workspaceId/business-profiles/:profileId/icp-generations': {
    tag: 'ICPs',
    summary:
      'Propose 1-3 ICPs from the confirmed profile and optional hints (first 3 free, then 5 credits)',
    body: GenerateIcpsRequestSchema,
    response: IcpGenerationSchema,
  },
  'GET workspaces/:workspaceId/icp-generations/:generationId': {
    tag: 'ICPs',
    summary: 'ICP generation progress',
    response: IcpGenerationSchema,
  },
  'GET workspaces/:workspaceId/icps/:icpId': {
    tag: 'ICPs',
    summary: 'One ICP version (sends an ETag)',
    response: IcpDetailSchema,
  },
  'PATCH workspaces/:workspaceId/icps/:icpId': {
    tag: 'ICPs',
    summary: 'Edit an ICP: a draft in place, an active version as a new draft version',
    body: UpdateIcpRequestSchema,
    response: IcpDetailSchema,
    ifMatch: true,
  },
  'POST workspaces/:workspaceId/icps/:icpId/activate': {
    tag: 'ICPs',
    summary: 'Activate this version (archives the active one of the same ICP)',
    response: IcpDetailSchema,
    ifMatch: true,
  },
  'POST workspaces/:workspaceId/icps/:icpId/archive': {
    tag: 'ICPs',
    summary: 'Archive this version',
    response: IcpDetailSchema,
    ifMatch: true,
  },
  'GET workspaces/:workspaceId/icps/:icpId/versions': {
    tag: 'ICPs',
    summary: 'All versions of this ICP, newest first',
    response: IcpVersionsSchema,
  },
  'GET workspaces/:workspaceId/icps/:icpId/compare': {
    tag: 'ICPs',
    summary: 'Fields changed from the previous version',
    response: IcpCompareSchema,
  },
  // ---- Guided onboarding (WS-08, ADR-0043)
  'GET workspaces/:workspaceId/onboarding': {
    tag: 'Onboarding',
    summary: 'Where the guided setup stands for a business, and milestones the caller has not seen',
    query: OnboardingQuerySchema,
    response: OnboardingStateSchema,
  },
  'POST workspaces/:workspaceId/milestones/:key/seen': {
    tag: 'Onboarding',
    summary: 'Record that the caller saw a milestone (shown once)',
  },
  'POST workspaces/:workspaceId/onboarding/dismiss': {
    tag: 'Onboarding',
    summary: 'Hide the setup checklist for the whole workspace (Owner)',
  },
  'POST workspaces/:workspaceId/onboarding/restore': {
    tag: 'Onboarding',
    summary: 'Show the setup checklist again (Owner)',
  },
  'GET workspaces/:workspaceId/icps': {
    tag: 'Dashboard',
    summary: 'Ideal customer profiles',
    response: IcpOverviewSchema,
  },
  'GET workspaces/:workspaceId/campaigns': {
    tag: 'Dashboard',
    summary: 'Campaigns',
    query: CampaignQuerySchema,
    response: Page(CampaignItemSchema),
  },
  'GET workspaces/:workspaceId/campaigns/:campaignId': {
    tag: 'Dashboard',
    summary: 'One campaign',
    response: CampaignDetailSchema,
  },
  // ---- Meetings (MTG-02, ADR-0067)
  'GET workspaces/:workspaceId/meetings': {
    tag: 'Meetings',
    summary: 'Upcoming meetings, or past and canceled ones',
    query: MeetingQuerySchema,
    response: z.object({ data: z.array(MeetingItemSchema), nextCursor: z.null() }),
  },
  'GET workspaces/:workspaceId/meetings/form': {
    tag: 'Meetings',
    summary: 'What logging a meeting with a person needs: leads, sequences that stop, hosts',
    query: MeetingFormQuerySchema,
    response: MeetingFormSchema,
  },
  'POST workspaces/:workspaceId/meetings': {
    tag: 'Meetings',
    summary: "Log a meeting: stops the person's sequences and moves the lead to Meeting booked",
    body: CreateMeetingRequestSchema,
    response: MeetingItemSchema,
  },
  'PATCH workspaces/:workspaceId/meetings/:meetingId': {
    tag: 'Meetings',
    summary: 'Reschedule or edit a meeting',
    body: UpdateMeetingRequestSchema,
    response: MeetingItemSchema,
    ifMatch: true,
  },
  'POST workspaces/:workspaceId/meetings/:meetingId/cancel': {
    tag: 'Meetings',
    summary: 'Cancel a meeting; the lead gets its earlier stage back, sequences stay stopped',
    response: MeetingItemSchema,
    ifMatch: true,
  },
  // ---- Notifications (NOT-01, NOT-02, ADR-0067)
  'GET workspaces/:workspaceId/notifications': {
    tag: 'Notifications',
    summary: "The caller's notifications, newest first",
    query: NotificationQuerySchema,
    response: NotificationPageSchema,
  },
  'GET workspaces/:workspaceId/notifications/unread-count': {
    tag: 'Notifications',
    summary: "The caller's unread notifications",
    response: UnreadCountSchema,
  },
  'POST workspaces/:workspaceId/notifications/read-all': {
    tag: 'Notifications',
    summary: 'Mark all as read',
    response: UnreadCountSchema,
  },
  'POST workspaces/:workspaceId/notifications/:notificationId/read': {
    tag: 'Notifications',
    summary: 'Mark one as read',
    response: UnreadCountSchema,
  },
  'GET workspaces/:workspaceId/notification-preferences': {
    tag: 'Notifications',
    summary: "The caller's notification emails and daily digest in this workspace",
    response: NotificationPreferencesSchema,
  },
  'PATCH workspaces/:workspaceId/notification-preferences': {
    tag: 'Notifications',
    summary: 'Turn optional notification emails or the daily digest on or off',
    body: UpdateNotificationPreferencesSchema,
    response: NotificationPreferencesSchema,
  },
  'GET workspaces/:workspaceId/integrations': {
    tag: 'Dashboard',
    summary: 'Connected integrations',
    response: IntegrationsSchema,
  },
  // ---- Integrations (DISC-01, ADR-0044)
  'GET workspaces/:workspaceId/integrations/data-source': {
    tag: 'Integrations',
    summary:
      'Whose data-provider key discovery and enrichment use (own key or ours) and its credit cost (ADR-0055)',
    response: DataSourceInfoSchema,
  },
  'POST workspaces/:workspaceId/integrations': {
    tag: 'Integrations',
    summary: 'Connect a provider with your own API key (tested before it is stored)',
    body: CreateConnectionRequestSchema,
    response: ProviderConnectionSchema,
  },
  'POST workspaces/:workspaceId/integrations/:connectionId/test': {
    tag: 'Integrations',
    summary: 'Test the stored key with the provider',
    response: ConnectionTestResultSchema,
  },
  'PUT workspaces/:workspaceId/integrations/:connectionId/credentials': {
    tag: 'Integrations',
    summary: 'Replace the key (the new key is tested first)',
    body: RotateCredentialsRequestSchema,
    response: ProviderConnectionSchema,
  },
  'POST workspaces/:workspaceId/integrations/:connectionId/default': {
    tag: 'Integrations',
    summary: 'Make this data-provider key the default for discovery and enrichment (ADR-0056)',
    response: ProviderConnectionSchema,
  },
  'POST workspaces/:workspaceId/integrations/:connectionId/revoke': {
    tag: 'Integrations',
    summary: 'Revoke the connection and destroy the stored key',
  },
  'GET workspaces/:workspaceId/billing': {
    tag: 'Dashboard',
    summary: 'Plan, usage and credits',
    response: BillingSchema,
  },
  // ---- Credits (BIL-03, ADR-0046)
  'GET workspaces/:workspaceId/billing/credits': {
    tag: 'Credits',
    summary: 'Credit balance, grants in spend order and the notice level',
    response: CreditBalanceSchema,
  },
  'GET workspaces/:workspaceId/billing/credits/history': {
    tag: 'Credits',
    summary: 'Credit ledger history (reservations, charges, releases), newest first',
    query: CreditHistoryQuerySchema,
    response: CreditHistoryPageSchema,
  },

  // ---- Payments (BIL-01, BIL-02, BIL-04 to BIL-06, ADR-0069)
  'GET workspaces/:workspaceId/billing/subscription': {
    tag: 'Billing',
    summary: 'Plan, renewal, planned change, grace period and read-only state',
    response: SubscriptionStateSchema,
  },
  'POST workspaces/:workspaceId/billing/checkout': {
    tag: 'Billing',
    summary: 'Start the payment of a plan or a credit pack; answers the hosted page to open',
    body: StartCheckoutSchema,
    response: HostedPageSchema,
  },
  'GET workspaces/:workspaceId/billing/checkouts/:checkoutId': {
    tag: 'Billing',
    summary: 'Whether a payment is confirmed (the return page polls it)',
    response: CheckoutStateSchema,
  },
  'POST workspaces/:workspaceId/billing/change/preview': {
    tag: 'Billing',
    summary: 'Price and date of a plan change, and the limits in the way',
    body: PlanChoiceSchema,
    response: ChangePreviewSchema,
  },
  'POST workspaces/:workspaceId/billing/change': {
    tag: 'Billing',
    summary: 'Change plan or add-ons: upgrades now, downgrades at period end',
    body: ChangePlanSchema,
    response: ChangeResultSchema,
  },
  'DELETE workspaces/:workspaceId/billing/change': {
    tag: 'Billing',
    summary: 'Keep the current plan: undo a planned change or cancellation',
    response: ChangeResultSchema,
  },
  'POST workspaces/:workspaceId/billing/portal': {
    tag: 'Billing',
    summary: 'Open the payment portal (card, invoices, cancel)',
    response: HostedPageSchema,
  },
  'POST webhooks/stripe': {
    tag: 'Billing',
    summary: 'Stripe webhooks; the Stripe-Signature header is the credential',
    response: z.object({ received: z.boolean() }),
    unversioned: true,
  },
  'GET billing/fake/checkout/:id': {
    tag: 'Billing',
    summary: 'Fake payment page (fake mode only)',
    response: 'html',
  },
  'GET billing/fake/checkout/:id/:act': {
    tag: 'Billing',
    summary: 'Fake payment step (fake mode only)',
    response: 'redirect',
  },
  'GET billing/fake/portal/:id': {
    tag: 'Billing',
    summary: 'Fake billing portal (fake mode only)',
    response: 'html',
  },
  'GET billing/fake/portal/:id/:act': {
    tag: 'Billing',
    summary: 'Fake billing portal step (fake mode only)',
    response: 'redirect',
  },
  'GET billing/fake/invoice/:id': {
    tag: 'Billing',
    summary: 'Fake invoice page (fake mode only)',
    response: 'html',
  },
  'GET billing/fake/invoice/:id/pay': {
    tag: 'Billing',
    summary: 'Fake invoice payment (fake mode only)',
    response: 'redirect',
  },

  // ---- Discovery (DISC-02, DISC-03, ADR-0047)
  'POST workspaces/:workspaceId/discovery-runs': {
    tag: 'Discovery',
    summary: 'Plan a discovery run from an active ICP, with the provider estimate',
    body: CreateDiscoveryRunRequestSchema,
    response: DiscoveryRunSchema,
  },
  'GET workspaces/:workspaceId/discovery-runs': {
    tag: 'Discovery',
    summary: 'Discovery runs that were started, newest first',
    query: DiscoveryRunQuerySchema,
    response: DiscoveryRunPageSchema,
  },
  'GET workspaces/:workspaceId/discovery-runs/:runId': {
    tag: 'Discovery',
    summary: 'One discovery run: plan, estimate and live progress',
    response: DiscoveryRunSchema,
  },
  'PATCH workspaces/:workspaceId/discovery-runs/:runId': {
    tag: 'Discovery',
    summary: 'Edit the search plan before running (re-estimates)',
    body: UpdateDiscoveryRunRequestSchema,
    response: DiscoveryRunSchema,
  },
  'POST workspaces/:workspaceId/discovery-runs/:runId/start': {
    tag: 'Discovery',
    summary: 'Start the run (confirmation required above 500 contacts; 0 platform credits)',
    body: StartDiscoveryRunRequestSchema,
    response: DiscoveryRunSchema,
  },
  // ---- Imports (DISC-04, ADR-0030, ADR-0048)
  'POST workspaces/:workspaceId/imports': {
    tag: 'Imports',
    summary: 'Upload a CSV (≤ 20 MB, ≤ 50,000 rows): detected columns, suggested mapping, preview',
    multipartFile: true,
    response: ImportUploadResultSchema,
  },
  'GET workspaces/:workspaceId/imports': {
    tag: 'Imports',
    summary: 'Imports that were started, newest first',
    query: ImportQuerySchema,
    response: ImportPageSchema,
  },
  'GET workspaces/:workspaceId/imports/:importId': {
    tag: 'Imports',
    summary: 'One import: mapping, attestation and progress',
    response: ImportBatchSchema,
  },
  'GET workspaces/:workspaceId/imports/:importId/preview': {
    tag: 'Imports',
    summary: 'The first 20 rows as uploaded (mapping step)',
    response: ImportPreviewSchema,
  },
  'PATCH workspaces/:workspaceId/imports/:importId': {
    tag: 'Imports',
    summary: 'Change the column mapping before starting',
    body: UpdateImportMappingRequestSchema,
    response: ImportBatchSchema,
  },
  'POST workspaces/:workspaceId/imports/:importId/start': {
    tag: 'Imports',
    summary: 'Attest the lawful basis and source, then start the import',
    body: StartImportRequestSchema,
    response: ImportBatchSchema,
  },
  'DELETE workspaces/:workspaceId/imports/:importId': {
    tag: 'Imports',
    summary: 'Discard an upload that was never started',
  },
  'GET workspaces/:workspaceId/imports/:importId/error-report': {
    tag: 'Imports',
    summary: 'Error report: row number and reason for every row not imported',
    response: 'csv',
  },
  // ---- Records (DISC-05, DISC-06, ADR-0049)
  'POST workspaces/:workspaceId/contacts': {
    tag: 'Records',
    summary: 'Add one contact (lawful basis required)',
    body: CreateContactRequestSchema,
    response: ContactDetailSchema,
  },
  'PATCH workspaces/:workspaceId/contacts/:contactId': {
    tag: 'Records',
    summary: 'Edit contact fields (If-Match); recorded as MANUAL provenance and audited',
    body: UpdateContactRequestSchema,
    response: ContactDetailSchema,
  },
  'POST workspaces/:workspaceId/contacts/bulk': {
    tag: 'Records',
    summary: 'Exclude, include, delete or restore up to 500 contacts',
    body: BulkRequestSchema,
    response: BulkResultSchema,
  },
  'POST workspaces/:workspaceId/contacts/export': {
    tag: 'Records',
    summary: 'Export matching contacts as CSV (Owner/Admin, recent re-auth, 10 per hour)',
    body: ContactExportRequestSchema,
    response: 'csv',
  },
  'POST workspaces/:workspaceId/companies': {
    tag: 'Records',
    summary: 'Add one company',
    body: CreateCompanyRequestSchema,
    response: CompanyDetailSchema,
  },
  'PATCH workspaces/:workspaceId/companies/:companyId': {
    tag: 'Records',
    summary: 'Edit company fields (If-Match)',
    body: UpdateCompanyRequestSchema,
    response: CompanyDetailSchema,
  },
  'POST workspaces/:workspaceId/companies/bulk': {
    tag: 'Records',
    summary: 'Exclude, include, delete (with their contacts) or restore up to 500 companies',
    body: BulkRequestSchema,
    response: BulkResultSchema,
  },
  'POST workspaces/:workspaceId/lead-lists': {
    tag: 'Records',
    summary: 'Create a lead list',
    body: CreateLeadListRequestSchema,
    response: LeadListSchema,
  },
  'PATCH workspaces/:workspaceId/lead-lists/:listId': {
    tag: 'Records',
    summary: 'Rename a lead list or change its description',
    body: UpdateLeadListRequestSchema,
    response: LeadListSchema,
  },
  'DELETE workspaces/:workspaceId/lead-lists/:listId': {
    tag: 'Records',
    summary: 'Delete a lead list (its leads stay)',
  },
  'POST workspaces/:workspaceId/lead-lists/:listId/members': {
    tag: 'Records',
    summary: 'Add leads, or contacts for an ICP (missing leads are created)',
    body: AddListMembersRequestSchema,
    response: AddListMembersResultSchema,
  },
  'POST workspaces/:workspaceId/lead-lists/:listId/members/remove': {
    tag: 'Records',
    summary: 'Remove leads from a list',
    body: RemoveListMembersRequestSchema,
    response: RemovedCountSchema,
  },
  // ---- Enrichment and verification (ENR-01 to ENR-04 basic, ADR-0050)
  'POST workspaces/:workspaceId/verifications': {
    tag: 'Enrichment',
    summary: "Verify contacts' emails (1 credit each; free when checked in the last 60 days)",
    body: ContactIdsRequestSchema,
    response: EnrichmentRequestResultSchema,
  },
  'POST workspaces/:workspaceId/contacts/enrich': {
    tag: 'Enrichment',
    summary:
      'Find missing emails (own data-provider key: 0 credits; our Hunter key: 1 credit per email found, ADR-0055)',
    body: ContactIdsRequestSchema,
    response: EnrichmentRequestResultSchema,
  },
  'POST workspaces/:workspaceId/contacts/:contactId/enrich': {
    tag: 'Enrichment',
    summary: "Find this contact's email (our key: 1 credit when found)",
    response: EnrichmentRequestResultSchema,
  },
  'POST workspaces/:workspaceId/companies/enrich': {
    tag: 'Enrichment',
    summary:
      'Fill missing company details (own data-provider key: 0 credits; ours: 1 credit when fields are filled)',
    body: CompanyIdsRequestSchema,
    response: EnrichmentRequestResultSchema,
  },
  'POST workspaces/:workspaceId/companies/:companyId/enrich': {
    tag: 'Enrichment',
    summary: "Fill this company's missing details",
    response: EnrichmentRequestResultSchema,
  },
  'POST workspaces/:workspaceId/companies/research': {
    tag: 'Enrichment',
    summary: 'Find homepage facts (2 credits per company; cached 90 days)',
    body: CompanyIdsRequestSchema,
    response: EnrichmentRequestResultSchema,
  },
  'POST workspaces/:workspaceId/companies/:companyId/research': {
    tag: 'Enrichment',
    summary: "Find this company's homepage facts (2 credits; cached 90 days)",
    response: EnrichmentRequestResultSchema,
  },
  'GET workspaces/:workspaceId/companies/:companyId/facts': {
    tag: 'Enrichment',
    summary: 'Homepage facts and research state',
    response: CompanyFactsSchema,
  },
  'POST workspaces/:workspaceId/companies/:companyId/facts': {
    tag: 'Enrichment',
    summary: 'Add a fact by hand, with its source link',
    body: CreateFactRequestSchema,
    response: CompanyFactsSchema,
  },
  'DELETE workspaces/:workspaceId/companies/:companyId/facts/:factId': {
    tag: 'Enrichment',
    summary: 'Remove a fact',
    response: CompanyFactsSchema,
  },
  // ---- Compliance: suppression list and country policy (CMP-01, CMP-02, ADR-0051)
  'GET workspaces/:workspaceId/suppressions': {
    tag: 'Compliance',
    summary: 'Suppression list: search by address or domain, filter by kind and reason',
    query: SuppressionListQuerySchema,
    response: SuppressionListSchema,
  },
  'POST workspaces/:workspaceId/suppressions': {
    tag: 'Compliance',
    summary: 'Suppress one address or domain (200 when it already was)',
    body: CreateSuppressionRequestSchema,
    response: CreateSuppressionResponseSchema,
  },
  'POST workspaces/:workspaceId/suppressions/import': {
    tag: 'Compliance',
    summary: 'Suppress the addresses and domains of a CSV (≤ 1 MB, ≤ 10,000 rows)',
    query: SuppressionImportQuerySchema,
    multipartFile: true,
    response: SuppressionImportResultSchema,
  },
  'DELETE workspaces/:workspaceId/suppressions/:suppressionId': {
    tag: 'Compliance',
    summary: 'Remove an entry (409 for opt-outs, complaints and data requests)',
  },
  'GET workspaces/:workspaceId/compliance/country-policy': {
    tag: 'Compliance',
    summary: 'Recipient country policy: defaults, overrides and attestations',
    response: CountryPolicyViewSchema,
  },
  'PUT workspaces/:workspaceId/compliance/country-policy/overrides/:country': {
    tag: 'Compliance',
    summary: 'Change the policy for one country, with an accepted attestation',
    body: SetCountryOverrideRequestSchema,
    response: CountryPolicyViewSchema,
  },
  'DELETE workspaces/:workspaceId/compliance/country-policy/overrides/:country': {
    tag: 'Compliance',
    summary: 'Reset one country to the default policy',
    response: CountryPolicyViewSchema,
  },
  'POST workspaces/:workspaceId/compliance/country-policy/attestations/:key': {
    tag: 'Compliance',
    summary: 'Accept a workspace attestation (implied consent for CA/AU, warning countries)',
    body: AcceptAttestationRequestSchema,
    response: CountryPolicyViewSchema,
  },
  'DELETE workspaces/:workspaceId/compliance/country-policy/attestations/:key': {
    tag: 'Compliance',
    summary: 'Withdraw a workspace attestation',
    response: CountryPolicyViewSchema,
  },
  // ---- Compliance: data subject requests (CMP-04, ADR-0059)
  'GET workspaces/:workspaceId/dsar-requests': {
    tag: 'Compliance',
    summary: 'Data requests: open ones by due date, or completed, rejected, all',
    query: DsarListQuerySchema,
    response: DsarListSchema,
  },
  'POST workspaces/:workspaceId/dsar-requests': {
    tag: 'Compliance',
    summary: 'Log an access, erasure or objection request (409 when one is already open)',
    body: CreateDsarRequestSchema,
    response: DsarDetailSchema,
  },
  'GET workspaces/:workspaceId/dsar-requests/:requestId': {
    tag: 'Compliance',
    summary: 'A request with what is held about the address while it is open',
    response: DsarDetailSchema,
  },
  'PATCH workspaces/:workspaceId/dsar-requests/:requestId': {
    tag: 'Compliance',
    summary: 'Change the notes (If-Match)',
    body: UpdateDsarRequestSchema,
    response: DsarDetailSchema,
  },
  'POST workspaces/:workspaceId/dsar-requests/:requestId/wait-for-identity': {
    tag: 'Compliance',
    summary: 'Mark the request as waiting for proof of identity (If-Match)',
    response: DsarDetailSchema,
  },
  'POST workspaces/:workspaceId/dsar-requests/:requestId/confirm-identity': {
    tag: 'Compliance',
    summary: 'Confirm the requester is the person (If-Match)',
    body: ConfirmDsarIdentitySchema,
    response: DsarDetailSchema,
  },
  'POST workspaces/:workspaceId/dsar-requests/:requestId/export': {
    tag: 'Compliance',
    summary: 'Download the access export as JSON (recent re-auth, 10 per hour)',
    response: DsarExportSchema,
  },
  'POST workspaces/:workspaceId/dsar-requests/:requestId/complete': {
    tag: 'Compliance',
    summary:
      'Complete an access request, or run the erasure or objection (recent re-auth, If-Match)',
    response: DsarDetailSchema,
  },
  'POST workspaces/:workspaceId/dsar-requests/:requestId/reject': {
    tag: 'Compliance',
    summary: 'Reject the request with a reason (If-Match)',
    body: RejectDsarRequestSchema,
    response: DsarDetailSchema,
  },
  // ---- Inbox (INB-01 to INB-05, ADR-0065, ADR-0066)
  'GET workspaces/:workspaceId/conversations': {
    tag: 'Inbox',
    summary: 'Inbox conversations',
    query: ConversationQuerySchema,
    response: Page(ConversationItemSchema),
  },
  'GET workspaces/:workspaceId/conversations/unread-count': {
    tag: 'Inbox',
    summary: 'Unread conversations, without snoozed ones',
    response: UnreadCountSchema,
  },
  'GET workspaces/:workspaceId/conversations/:conversationId': {
    tag: 'Inbox',
    summary: 'One conversation; `images=1` includes remote images',
    query: ConversationDetailQuerySchema,
    response: ConversationDetailSchema,
  },
  'PATCH workspaces/:workspaceId/conversations/:conversationId': {
    tag: 'Inbox',
    summary: 'Mark a conversation read, done, open again or snoozed',
    body: UpdateConversationRequestSchema,
    response: ConversationDetailSchema,
  },
  'PUT workspaces/:workspaceId/conversations/:conversationId/assignee': {
    tag: 'Inbox',
    summary: 'Assign the conversation and its open tasks to a member, or to nobody',
    body: AssignConversationRequestSchema,
    response: ConversationDetailSchema,
  },
  'POST workspaces/:workspaceId/conversations/:conversationId/replies': {
    tag: 'Inbox',
    summary: 'Send a reply from the mailbox of the conversation (sent by the worker)',
    body: SendReplyRequestSchema,
    response: PendingReplySchema,
  },
  'GET workspaces/:workspaceId/conversations/:conversationId/suggestion': {
    tag: 'Inbox',
    summary: 'The newest suggested reply for the latest message',
    response: SuggestionStateSchema,
  },
  'POST workspaces/:workspaceId/conversations/:conversationId/suggestion': {
    tag: 'Inbox',
    summary: 'Ask for a suggested reply (1 credit when it is usable)',
    body: RequestSuggestionSchema,
    response: SuggestionStateSchema,
  },
  'GET workspaces/:workspaceId/booking-link': {
    tag: 'Inbox',
    summary: "The caller's booking link and the workspace's",
    response: BookingLinksSchema,
  },
  'PUT workspaces/:workspaceId/booking-link': {
    tag: 'Inbox',
    summary: "Set or clear the caller's own booking link",
    body: SetBookingLinkRequestSchema,
    response: BookingLinksSchema,
  },
  'PATCH workspaces/:workspaceId/conversations/:conversationId/messages/:messageId/classification':
    {
      tag: 'Inbox',
      summary: 'Change or confirm the category of a reply; its actions follow the new category',
      body: OverrideClassificationRequestSchema,
      response: ConversationDetailSchema,
    },
  'PATCH workspaces/:workspaceId/tasks/:taskId': {
    tag: 'Inbox',
    summary: 'Mark an inbox task done or dismiss it',
    body: UpdateTaskRequestSchema,
    response: TaskSchema,
  },
  // ---- Scoring: overrides, disqualification, rescoring (SCO-03, SCO-04, ADR-0052)
  'PUT workspaces/:workspaceId/leads/:leadId/tier-override': {
    tag: 'Scoring',
    summary: 'Set the tier of a lead by hand, with a reason (kept on rescoring)',
    body: TierOverrideRequestSchema,
    response: LeadScoreCardSchema,
  },
  'DELETE workspaces/:workspaceId/leads/:leadId/tier-override': {
    tag: 'Scoring',
    summary: 'Remove the override: the computed tier applies again',
    response: LeadScoreCardSchema,
  },
  'POST workspaces/:workspaceId/leads/:leadId/disqualify': {
    tag: 'Scoring',
    summary: 'Disqualify a lead with a reason',
    body: DisqualifyLeadRequestSchema,
    response: LeadScoreCardSchema,
  },
  'POST workspaces/:workspaceId/leads/:leadId/requalify': {
    tag: 'Scoring',
    summary: 'Undo a disqualification (the earlier stage is restored)',
    response: LeadScoreCardSchema,
  },
  'POST workspaces/:workspaceId/leads/rescore': {
    tag: 'Scoring',
    summary: 'Rescore every lead of an ICP with its active version (202; poll the ICP scoring)',
    body: RescoreLeadsRequestSchema,
    response: IcpScoringSchema,
  },
  'GET workspaces/:workspaceId/icps/:icpId/scoring': {
    tag: 'Scoring',
    summary: 'Scoring weights of an ICP version and rescore progress',
    response: IcpScoringSchema,
  },
  // ---- Mailboxes and sending domains (MBX-02, MBX-04 to MBX-06, ADR-0053)
  'GET workspaces/:workspaceId/mailboxes': {
    tag: 'Mailboxes',
    summary: 'Mailboxes of the workspace, with status, limits, health and plan usage',
    response: MailboxListSchema,
  },
  'POST workspaces/:workspaceId/mailboxes': {
    tag: 'Mailboxes',
    summary: 'Connect an SMTP/IMAP mailbox (tested first; 422 with the mapped error)',
    body: ConnectSmtpImapRequestSchema,
    response: MailboxSchema,
  },
  'GET workspaces/:workspaceId/mailboxes/:mailboxId': {
    tag: 'Mailboxes',
    summary: 'One mailbox (never its password)',
    response: MailboxSchema,
  },
  'POST workspaces/:workspaceId/mailboxes/:mailboxId/test': {
    tag: 'Mailboxes',
    summary: 'Log in with the stored credentials and update the status',
    response: MailboxTestResultSchema,
  },
  'PUT workspaces/:workspaceId/mailboxes/:mailboxId/credentials': {
    tag: 'Mailboxes',
    summary: 'Reconnect with a new password (tested first; the old one stays on failure)',
    body: ReplaceMailboxCredentialsRequestSchema,
    response: MailboxSchema,
  },
  'PATCH workspaces/:workspaceId/mailboxes/:mailboxId': {
    tag: 'Mailboxes',
    summary: 'Daily limit (above 50 needs the acknowledgement), spacing, name, signature',
    body: UpdateMailboxSettingsRequestSchema,
    response: MailboxSchema,
  },
  'POST workspaces/:workspaceId/mailboxes/:mailboxId/pause': {
    tag: 'Mailboxes',
    summary: 'Pause sending from the mailbox',
    response: MailboxSchema,
  },
  'POST workspaces/:workspaceId/mailboxes/:mailboxId/resume': {
    tag: 'Mailboxes',
    summary: 'Resume a paused mailbox',
    response: MailboxSchema,
  },
  'DELETE workspaces/:workspaceId/mailboxes/:mailboxId': {
    tag: 'Mailboxes',
    summary: 'Disconnect: delete the credentials and free the plan slot',
  },
  // ---- OAuth mailboxes (MBX-01 Microsoft 365, MBX-03 Gmail test users; ADR-0054)
  'GET workspaces/:workspaceId/mailboxes/oauth/providers': {
    tag: 'Mailboxes',
    summary: 'Microsoft and Google sign-in buttons: set up here, and allowed for this user',
    response: MailboxOAuthProvidersSchema,
  },
  'GET workspaces/:workspaceId/mailboxes/oauth/:provider/start': {
    tag: 'Mailboxes',
    summary: 'Start mailbox consent (redirects to Microsoft or Google; `mailboxId` reconnects)',
    query: MailboxOAuthStartQuerySchema,
    response: 'redirect',
  },
  'GET mailboxes/oauth/:provider/callback': {
    tag: 'Mailboxes',
    summary: 'Provider callback: connects or reconnects, then redirects to Channels with ?mailbox=',
    response: 'redirect',
  },
  'GET mailboxes/oauth/fake/:provider': {
    tag: 'Mailboxes',
    summary: 'Fake mailbox consent page (fake mode only)',
    response: 'html',
  },
  'GET mailboxes/oauth/fake/:provider/authorize': {
    tag: 'Mailboxes',
    summary: 'Fake mailbox consent step (fake mode only)',
    response: 'redirect',
  },
  'GET workspaces/:workspaceId/sending-domains': {
    tag: 'Mailboxes',
    summary: 'Sending domains in use, with SPF, DKIM, DMARC and MX results',
    response: SendingDomainListSchema,
  },
  'POST workspaces/:workspaceId/sending-domains/:domainId/check': {
    tag: 'Mailboxes',
    summary: 'Re-check the DNS records now',
    response: SendingDomainSchema,
  },
  'PATCH workspaces/:workspaceId/sending-domains/:domainId': {
    tag: 'Mailboxes',
    summary: 'Set extra DKIM selectors to check, then re-check',
    body: UpdateSendingDomainRequestSchema,
    response: SendingDomainSchema,
  },
  'POST workspaces/:workspaceId/discovery-runs/:runId/cancel': {
    tag: 'Discovery',
    summary: 'Cancel the run; results found so far are kept',
    response: DiscoveryRunSchema,
  },

  // ---- Campaigns (P3.2: CAM-01/02/03/06/07, ADR-0057)
  'POST workspaces/:workspaceId/campaigns': {
    tag: 'Campaigns',
    summary: 'Create a draft campaign with the default sequence',
    body: CreateCampaignRequestSchema,
    response: CampaignSetupSchema,
  },
  'POST workspaces/:workspaceId/campaigns/quick-start': {
    tag: 'Campaigns',
    summary: 'Quick start: a draft campaign whose leads are found, checked, enrolled and drafted',
    body: QuickStartRequestSchema,
    response: QuickStartResultSchema,
  },
  'GET workspaces/:workspaceId/campaigns/:campaignId/lead-run': {
    tag: 'Campaigns',
    summary: "The campaign's latest lead run (Quick start or lead refill)",
    response: CampaignLeadRunStateSchema,
  },
  'PUT workspaces/:workspaceId/campaigns/:campaignId/lead-refill': {
    tag: 'Campaigns',
    summary: 'Turn lead refill on or off, with its monthly credit cap and tiers',
    body: UpdateLeadRefillRequestSchema,
    response: CampaignSetupSchema,
    ifMatch: true,
  },
  'GET workspaces/:workspaceId/campaigns/:campaignId/setup': {
    tag: 'Campaigns',
    summary: 'Everything the campaign wizard edits (with an ETag)',
    response: CampaignSetupSchema,
  },
  'PATCH workspaces/:workspaceId/campaigns/:campaignId': {
    tag: 'Campaigns',
    summary: 'Update settings, schedule and sender mailboxes',
    body: UpdateCampaignRequestSchema,
    response: CampaignSetupSchema,
    ifMatch: true,
  },
  'POST workspaces/:workspaceId/campaigns/:campaignId/archive': {
    tag: 'Campaigns',
    summary: 'Archive a draft or completed campaign',
    response: CampaignSetupSchema,
    ifMatch: true,
  },
  'PUT workspaces/:workspaceId/campaigns/:campaignId/steps': {
    tag: 'Campaigns',
    summary: 'Replace the email sequence (1 to 6 steps)',
    body: ReplaceSequenceRequestSchema,
    response: CampaignSetupSchema,
    ifMatch: true,
  },
  'GET workspaces/:workspaceId/campaigns/:campaignId/enrollments': {
    tag: 'Campaigns',
    summary: 'Enrolled leads, newest first',
    query: CampaignEnrollmentQuerySchema,
    response: CampaignEnrollmentPageSchema,
  },
  'POST workspaces/:workspaceId/campaigns/:campaignId/enrollments/preview': {
    tag: 'Campaigns',
    summary: 'How many leads a source would enroll, and why others are skipped',
    body: EnrollmentRequestSchema,
    response: EnrollmentPreviewSchema,
  },
  'POST workspaces/:workspaceId/campaigns/:campaignId/enrollments': {
    tag: 'Campaigns',
    summary: 'Enroll leads from a list, ICP tiers or picked contacts',
    body: EnrollmentRequestSchema,
    response: EnrollmentResultSchema,
  },
  'POST workspaces/:workspaceId/campaigns/:campaignId/enrollments/remove': {
    tag: 'Campaigns',
    summary: 'Remove leads that were never contacted',
    body: RemoveEnrollmentsRequestSchema,
    response: RemovedCountSchema,
  },
  'POST workspaces/:workspaceId/campaigns/:campaignId/enrollments/stop': {
    tag: 'Campaigns',
    summary: 'Stop live leads by hand (SND-07); returns updated and skipped counts',
    body: StopEnrollmentsRequestSchema,
    response: StopEnrollmentsResultSchema,
  },

  // ---- Drafts and launch approval (P3.3: CAM-04/05, APR-01 to APR-04, ADR-0058)
  'GET workspaces/:workspaceId/campaigns/:campaignId/drafts/summary': {
    tag: 'Drafts',
    summary: 'Draft counts by step and status, credits and the first-day volume',
    response: DraftSummarySchema,
  },
  'POST workspaces/:workspaceId/campaigns/:campaignId/drafts/generate': {
    tag: 'Drafts',
    summary: 'Write a draft for every enrolled lead of a step (1 credit each; L0 free)',
    body: GenerateDraftsRequestSchema,
    response: GenerateDraftsResultSchema,
  },
  'GET workspaces/:workspaceId/campaigns/:campaignId/drafts': {
    tag: 'Drafts',
    summary: 'The review queue',
    query: DraftQuerySchema,
    response: DraftPageSchema,
  },
  'POST workspaces/:workspaceId/campaigns/:campaignId/drafts/approve-passing': {
    tag: 'Drafts',
    summary: 'Approve every draft with no lint issue and no injection suspicion',
    body: ApprovePassingRequestSchema,
    response: ApprovePassingResultSchema,
  },
  'POST workspaces/:workspaceId/drafts/bulk-approve': {
    tag: 'Drafts',
    summary: 'Approve drafts without blocking issues (up to 500)',
    body: BulkApproveRequestSchema,
    response: BulkApproveResultSchema,
  },
  'GET workspaces/:workspaceId/drafts/:draftId': {
    tag: 'Drafts',
    summary: 'A draft with its lint issues and the facts it used (with an ETag)',
    response: DraftDetailSchema,
  },
  'PATCH workspaces/:workspaceId/drafts/:draftId': {
    tag: 'Drafts',
    summary: 'Edit a draft (re-linted), optionally approving it',
    body: EditDraftRequestSchema,
    response: DraftDetailSchema,
    ifMatch: true,
  },
  'POST workspaces/:workspaceId/drafts/:draftId/approve': {
    tag: 'Drafts',
    summary: 'Approve a draft without blocking issues',
    response: DraftDetailSchema,
    ifMatch: true,
  },
  'POST workspaces/:workspaceId/drafts/:draftId/regenerate': {
    tag: 'Drafts',
    summary: 'Write a new version (1 credit), optionally with an instruction',
    body: RegenerateDraftRequestSchema,
    response: DraftDetailSchema,
  },
  'POST workspaces/:workspaceId/drafts/:draftId/reject': {
    tag: 'Drafts',
    summary: "Reject a draft: this lead won't be emailed",
    response: DraftDetailSchema,
  },
  'GET workspaces/:workspaceId/campaigns/:campaignId/launch-checks': {
    tag: 'Campaigns',
    summary: 'Run the launch checks',
    response: LaunchChecksSchema,
  },
  'POST workspaces/:workspaceId/campaigns/:campaignId/launch': {
    tag: 'Campaigns',
    summary: 'Launch now or schedule (needs every blocking check green)',
    response: LaunchResultSchema,
    ifMatch: true,
  },
  'GET workspaces/:workspaceId/campaigns/:campaignId/resume-checks': {
    tag: 'Campaigns',
    summary: 'Run the resume checks (SND-07)',
    response: LaunchChecksSchema,
  },
  'POST workspaces/:workspaceId/campaigns/:campaignId/pause': {
    tag: 'Campaigns',
    summary: 'Pause an Active campaign; queued sends are released (SND-07)',
    response: LaunchResultSchema,
    ifMatch: true,
  },
  'POST workspaces/:workspaceId/campaigns/:campaignId/resume': {
    tag: 'Campaigns',
    summary: 'Resume a Paused campaign after the resume checks (SND-07)',
    response: LaunchResultSchema,
    ifMatch: true,
  },
  'POST workspaces/:workspaceId/campaigns/:campaignId/submit-for-approval': {
    tag: 'Campaigns',
    summary: 'Ask an Owner or Admin to approve the launch',
    response: LaunchResultSchema,
    ifMatch: true,
  },
  'GET workspaces/:workspaceId/campaign-approvals': {
    tag: 'Campaigns',
    summary: 'Launch requests',
    query: ApprovalQuerySchema,
    response: ApprovalPageSchema,
  },
  'POST workspaces/:workspaceId/campaign-approvals/:approvalId/approve': {
    tag: 'Campaigns',
    summary: 'Approve a launch request (not your own)',
    response: LaunchResultSchema,
  },
  'POST workspaces/:workspaceId/campaign-approvals/:approvalId/reject': {
    tag: 'Campaigns',
    summary: 'Send a launch request back to Draft with a comment',
    body: RejectLaunchRequestSchema,
    response: LaunchResultSchema,
  },

  // ---- System
  // ---- Unsubscribe links (SND-05, ADR-0062): HTML pages on the links domain and the app host
  'GET u/:token': {
    tag: 'Compliance',
    summary: 'Unsubscribe confirmation page (changes nothing; 400 for an invalid link)',
    response: 'html',
    unversioned: true,
  },
  'POST u/:token': {
    tag: 'Compliance',
    summary:
      'Unsubscribe: the page form or an RFC 8058 one-click request (List-Unsubscribe=One-Click)',
    response: 'html',
    unversioned: true,
  },

  'GET workspaces/:workspaceId/audit-log': {
    tag: 'Workspaces',
    summary: 'Who did what in the workspace, newest first (Owner, Admin and Support)',
    query: AuditLogQuerySchema,
    response: AuditLogPageSchema,
  },

  // ---- Super Admin console (SA-01 to SA-06, ADR-0071): role, allowed address, two-step check
  'GET admin/mfa': {
    tag: 'Admin',
    summary: 'Two-step sign-in: set up or not, and until when this sign-in counts',
    response: MfaStatusSchema,
  },
  'POST admin/mfa/setup': {
    tag: 'Admin',
    summary: 'Start setting up an authenticator app; the secret is returned once',
    response: MfaSetupSchema,
  },
  'POST admin/mfa/confirm': {
    tag: 'Admin',
    summary: 'Finish the setup with the first code; returns the recovery codes once',
    body: MfaCodeRequestSchema,
    response: RecoveryCodesSchema,
  },
  'POST admin/mfa/verify': {
    tag: 'Admin',
    summary: 'Pass the two-step check for 12 hours (app or recovery code); replaces the session',
    body: MfaCodeRequestSchema,
    response: MfaStatusSchema,
  },
  'POST admin/mfa/recovery-codes': {
    tag: 'Admin',
    summary: 'New recovery codes; the old ones stop working',
    response: RecoveryCodesSchema,
  },
  'GET admin/workspaces': {
    tag: 'Admin',
    summary: 'Every workspace with its plan, standing and numbers of the last 7 days',
    query: AdminWorkspaceQuerySchema,
    response: AdminWorkspacePageSchema,
  },
  'GET admin/workspaces/:targetWorkspaceId': {
    tag: 'Admin',
    summary: 'One workspace with its limits, credits and kill switches',
    response: AdminWorkspaceDetailSchema,
  },
  'POST admin/workspaces/:targetWorkspaceId/credits': {
    tag: 'Admin',
    summary: 'Add or remove credits by hand; the customer sees it with the reason; audited',
    body: AdjustCreditsRequestSchema,
    response: AdjustCreditsResultSchema,
  },
  'PUT admin/workspaces/:targetWorkspaceId/limits/:key': {
    tag: 'Admin',
    summary: 'Set a custom limit in place of the plan; audited',
    body: SetCustomLimitRequestSchema,
    response: AdminWorkspaceDetailSchema,
  },
  'POST admin/workspaces/:targetWorkspaceId/limits/:key/end': {
    tag: 'Admin',
    summary: 'End a custom limit; audited',
    body: ReasonRequestSchema,
    response: AdminWorkspaceDetailSchema,
  },
  'GET admin/impersonations': {
    tag: 'Admin',
    summary: 'Support sessions, newest first',
    query: SupportSessionQuerySchema,
    response: SupportSessionPageSchema,
  },
  'POST admin/impersonations': {
    tag: 'Admin',
    summary: 'Open one workspace read-only for 30 minutes; the Owner is told; audited',
    body: StartSupportRequestSchema,
    response: z.object({ support: ActiveSupportSchema, workspaceSlug: z.string() }),
  },
  'POST admin/impersonations/current/write': {
    tag: 'Admin',
    summary: 'Allow safe fixes for 10 minutes after typing the workspace name; audited',
    body: SupportWriteRequestSchema,
    response: z.object({ support: ActiveSupportSchema }),
  },
  'DELETE admin/impersonations/current': {
    tag: 'Admin',
    summary: 'Leave the support session of this browser; audited',
  },
  'DELETE admin/impersonations/:supportSessionId': {
    tag: 'Admin',
    summary: 'End any support session; audited',
  },
  'GET admin/system-health': {
    tag: 'Admin',
    summary: 'Database, Valkey, worker, queues, provider errors, AI spend and webhooks',
    response: SystemHealthSchema,
  },
  'GET admin/audit-log': {
    tag: 'Admin',
    summary: 'What Super Admins did, newest first',
    query: PlatformAuditQuerySchema,
    response: PlatformAuditPageSchema,
  },
  'GET admin/kill-switches': {
    tag: 'Admin',
    summary: 'Active kill switches (all with includeCleared=true)',
    query: KillSwitchListQuerySchema,
    response: z.object({ data: z.array(KillSwitchSchema) }),
  },
  'POST admin/kill-switches': {
    tag: 'Admin',
    summary: 'Set a kill switch (sending, AI or provider); audited',
    body: SetKillSwitchRequestSchema,
    response: SetKillSwitchResultSchema,
  },
  'DELETE admin/kill-switches/:killSwitchId': {
    tag: 'Admin',
    summary: 'Clear a kill switch; audited',
    response: z.object({ killSwitch: KillSwitchSchema }),
  },
  'PATCH admin/workspaces/:targetWorkspaceId/standing': {
    tag: 'Admin',
    summary: "Change a workspace's sending standing; SUSPENDED pauses its campaigns",
    body: SetStandingRequestSchema,
    response: SetStandingResultSchema,
  },

  'GET health/live': {
    tag: 'System',
    summary: 'Liveness',
    response: LivenessSchema,
    unversioned: true,
  },
  'GET health/ready': {
    tag: 'System',
    summary: 'Readiness (503 when a dependency is down)',
    response: HealthReportSchema,
    unversioned: true,
  },
  'GET system/info': { tag: 'System', summary: 'Build information', response: SystemInfoSchema },
};
