import { z } from 'zod';

// The audit trail as people read it (PRD CMP-06, SA-05, ADR-0071). Every recorded action must be
// listed here: `AuditService.record` only takes an `AuditAction`, so a new one without a sentence
// does not compile.

export const AUDIT_GROUPS = {
  sign_in: 'Sign-in',
  members: 'Members',
  settings: 'Settings',
  integrations: 'Data providers and mailboxes',
  campaigns: 'Campaigns',
  inbox: 'Inbox and meetings',
  data: 'Contacts and data',
  compliance: 'Compliance',
  billing: 'Billing and credits',
  support: 'Support and platform',
} as const;
export type AuditGroup = keyof typeof AUDIT_GROUPS;
export const AUDIT_GROUP_KEYS = Object.keys(AUDIT_GROUPS) as [AuditGroup, ...AuditGroup[]];

/** What happened, read after a name: "Dana launched a campaign". */
export const AUDIT_ACTIONS = {
  'auth.signup': ['sign_in', 'signed up'],
  'auth.signed_up': ['sign_in', 'signed up'],
  'auth.login_succeeded': ['sign_in', 'signed in'],
  'auth.login_failed': ['sign_in', 'entered a wrong password'],
  'auth.account_locked': ['sign_in', 'was locked out after too many wrong passwords'],
  'auth.logout': ['sign_in', 'signed out'],
  'auth.email_verified': ['sign_in', 'confirmed their email address'],
  'auth.email_change_requested': ['sign_in', 'asked to change their email address'],
  'auth.email_changed': ['sign_in', 'changed their email address'],
  'auth.email_change_reverted': ['sign_in', 'undid an email address change'],
  'auth.identity_linked': ['sign_in', 'linked a Google or Microsoft account'],
  'auth.identity_unlinked': ['sign_in', 'unlinked a Google or Microsoft account'],
  'auth.password_changed': ['sign_in', 'changed their password'],
  'auth.password_reset': ['sign_in', 'reset their password'],
  'auth.profile_updated': ['sign_in', 'updated their profile'],
  'session.revoked': ['sign_in', 'signed out a device'],
  'sessions.revoked_others': ['sign_in', 'signed out all other devices'],

  'member.invited': ['members', 'invited a member'],
  'member.role_changed': ['members', "changed a member's role"],
  'member.removed': ['members', 'removed a member'],
  'member.left': ['members', 'left the workspace'],
  'member.booking_link_changed': ['members', 'changed their booking link'],
  'invitation.created': ['members', 'invited a member'],
  'invitation.resent': ['members', 'sent an invitation again'],
  'invitation.revoked': ['members', 'withdrew an invitation'],
  'invitation.accepted': ['members', 'joined the workspace'],
  'workspace.ownership_transferred': ['members', 'made someone else the Owner'],

  'workspace.created': ['settings', 'created the workspace'],
  'workspace.settings_updated': ['settings', 'changed the workspace settings'],
  'workspace.onboarding_dismissed': ['settings', 'hid the setup checklist'],
  'workspace.onboarding_restored': ['settings', 'showed the setup checklist again'],
  'workspace.deletion_requested': ['settings', 'asked to delete the workspace'],
  'workspace.restored': ['settings', 'restored the workspace'],
  'workspace.purged': ['settings', 'deleted the workspace for good'],
  'business_profile.created': ['settings', 'added a business'],
  'business_profile.updated': ['settings', 'edited a business'],
  'business_profile.confirmed': ['settings', 'confirmed a business profile'],
  'business_profile.analysis_requested': ['settings', 'started a website analysis'],
  'business_profile.archived': ['settings', 'archived a business'],
  'business_profile.unarchived': ['settings', 'restored a business'],
  'offering.created': ['settings', 'added an offering'],
  'offering.updated': ['settings', 'edited an offering'],
  'offering.archived': ['settings', 'archived an offering'],
  'offering.unarchived': ['settings', 'restored an offering'],
  'offering.reordered': ['settings', 'reordered the offerings'],
  'icp.generation_requested': ['settings', 'asked for ICP proposals'],
  'icp.updated': ['settings', 'edited an ICP'],
  'icp.version_created': ['settings', 'started a new ICP version'],
  'icp.activated': ['settings', 'activated an ICP'],
  'icp.archived': ['settings', 'archived an ICP'],

  'integration.connected': ['integrations', 'connected a data provider key'],
  'integration.rotated': ['integrations', 'replaced a data provider key'],
  'integration.revoked': ['integrations', 'removed a data provider key'],
  'integration.tested': ['integrations', 'tested a data provider key'],
  'integration.default_set': ['integrations', 'changed the default data provider'],
  'mailbox.connected': ['integrations', 'connected a mailbox'],
  'mailbox.reconnected': ['integrations', 'reconnected a mailbox'],
  'mailbox.disconnected': ['integrations', 'disconnected a mailbox'],
  'mailbox.settings_updated': ['integrations', 'changed mailbox settings'],
  'mailbox.high_limit_acknowledged': ['integrations', 'accepted a high daily limit for a mailbox'],
  'mailbox.status_changed': ['integrations', 'changed the status of a mailbox'],
  'sending_domain.checked': ['integrations', 'checked a sending domain'],
  'sending_domain.updated': ['integrations', 'changed a sending domain'],

  'campaign.created': ['campaigns', 'created a campaign'],
  'campaign.quick_started': ['campaigns', 'started a campaign with Quick start'],
  'campaign.updated': ['campaigns', 'edited a campaign'],
  'campaign.sequence_updated': ['campaigns', 'edited the emails of a campaign'],
  'campaign.archived': ['campaigns', 'archived a campaign'],
  'campaign.returned_to_draft': ['campaigns', 'sent a campaign back to Draft by changing it'],
  'campaign.submitted_for_approval': ['campaigns', 'asked for approval to launch a campaign'],
  'campaign.launch_approved': ['campaigns', 'approved a campaign launch'],
  'campaign.launch_rejected': ['campaigns', 'sent a launch request back'],
  'campaign.approval_stale': ['campaigns', 'opened a launch request that had changed'],
  'campaign.launched': ['campaigns', 'launched a campaign'],
  'campaign.paused': ['campaigns', 'paused a campaign'],
  'campaign.resumed': ['campaigns', 'resumed a campaign'],
  'campaign.auto_paused': ['campaigns', 'paused a campaign automatically'],
  'campaign.auto_resumed': ['campaigns', 'resumed a campaign automatically'],
  'campaign.leads_enrolled': ['campaigns', 'added leads to a campaign'],
  'campaign.leads_removed': ['campaigns', 'removed leads from a campaign'],
  'campaign.leads_stopped': ['campaigns', 'stopped leads in a campaign'],
  'campaign.lead_refill_changed': ['campaigns', 'changed lead refill'],
  'campaign.lead_refill_stopped': ['campaigns', 'turned lead refill off automatically'],
  'campaign.lead_run_finished': ['campaigns', 'finished preparing leads for a campaign'],
  'campaign.lead_run_failed': ['campaigns', 'could not finish preparing leads for a campaign'],
  'campaign_recipient.out_of_office_paused': [
    'campaigns',
    'paused a lead because of an out-of-office reply',
  ],
  'drafts.generate_requested': ['campaigns', 'asked for drafts'],
  'draft.edited': ['campaigns', 'edited a draft'],
  'draft.edited_and_approved': ['campaigns', 'edited and approved a draft'],
  'draft.approved': ['campaigns', 'approved a draft'],
  'draft.bulk_approved': ['campaigns', 'approved several drafts'],
  'draft.rejected': ['campaigns', 'rejected a draft'],
  'draft.regenerate_requested': ['campaigns', 'asked for a new draft'],

  'conversation.replied': ['inbox', 'answered a conversation'],
  'conversation.assigned': ['inbox', 'assigned a conversation'],
  'conversation.unassigned': ['inbox', 'unassigned a conversation'],
  'reply_classification.overridden': ['inbox', 'corrected the category of a reply'],
  'meeting.created': ['inbox', 'logged a meeting'],
  'meeting.updated': ['inbox', 'edited a meeting'],
  'meeting.rescheduled': ['inbox', 'moved a meeting'],
  'meeting.canceled': ['inbox', 'cancelled a meeting'],

  'contact.created': ['data', 'added a contact'],
  'contact.updated': ['data', 'edited a contact'],
  'contacts.bulk_exclude': ['data', 'excluded contacts'],
  'contacts.bulk_include': ['data', 'included contacts again'],
  'contacts.bulk_delete': ['data', 'deleted contacts'],
  'contacts.bulk_restore': ['data', 'restored contacts'],
  'contacts.verification_requested': ['data', 'asked to verify email addresses'],
  'contacts.exported': ['data', 'exported contacts'],
  'leads.exported': ['data', 'exported leads'],
  'campaign_results.exported': ['data', 'exported campaign results'],
  'meetings.exported': ['data', 'exported meetings'],
  'company.created': ['data', 'added a company'],
  'company.updated': ['data', 'edited a company'],
  'companies.bulk_exclude': ['data', 'excluded companies'],
  'companies.bulk_include': ['data', 'included companies again'],
  'companies.bulk_delete': ['data', 'deleted companies'],
  'companies.bulk_restore': ['data', 'restored companies'],
  'contacts.email_search_requested': ['data', 'asked to find email addresses'],
  'companies.enrichment_requested': ['data', 'asked to complete company details'],
  'companies.research_requested': ['data', 'asked for homepage facts'],
  'research_fact.added': ['data', 'added a company fact'],
  'research_fact.removed': ['data', 'removed a company fact'],
  'lead_list.created': ['data', 'created a list'],
  'lead_list.updated': ['data', 'renamed a list'],
  'lead_list.deleted': ['data', 'deleted a list'],
  'lead_list.members_added': ['data', 'added contacts to a list'],
  'lead_list.members_removed': ['data', 'removed contacts from a list'],
  'lead.tier_overridden': ['data', 'set the tier of a lead'],
  'lead.override_cleared': ['data', 'cleared the tier set for a lead'],
  'lead.disqualified': ['data', 'disqualified a lead'],
  'lead.requalified': ['data', 'requalified a lead'],
  'leads.rescore_requested': ['data', 'asked to score leads again'],
  'discovery.planned': ['data', 'planned a lead search'],
  'discovery.started': ['data', 'started a lead search'],
  'discovery.canceled': ['data', 'stopped a lead search'],
  'import.uploaded': ['data', 'uploaded a CSV file'],
  'import.started': ['data', 'started a CSV import'],
  'import.completed': ['data', 'finished a CSV import'],
  'import.discarded': ['data', 'discarded a CSV file'],

  'contact.unsubscribed': ['compliance', 'recorded an unsubscribe'],
  'suppression.added': ['compliance', 'added an entry to the suppression list'],
  'suppression.removed': ['compliance', 'removed an entry from the suppression list'],
  'suppressions.imported': ['compliance', 'imported a suppression list'],
  'compliance.attestation_accepted': ['compliance', 'accepted a compliance statement'],
  'compliance.attestation_revoked': ['compliance', 'withdrew a compliance statement'],
  'country_policy.override_set': ['compliance', 'changed the rule for a country'],
  'country_policy.override_cleared': ['compliance', 'cleared the rule for a country'],
  'dsar.received': ['compliance', 'logged a data request'],
  'dsar.updated': ['compliance', 'edited a data request'],
  'dsar.status_changed': ['compliance', 'moved a data request forward'],
  'dsar.rejected': ['compliance', 'rejected a data request'],
  'dsar.exported': ['compliance', 'exported the data of a data request'],
  'dsar.completed': ['compliance', 'completed a data request'],
  'dsar.erasure_reapplied': ['compliance', 'erased a person again after a database restore'],

  'billing.checkout_started': ['billing', 'opened the checkout'],
  'billing.change_requested': ['billing', 'changed the plan'],
  'billing.change_undone': ['billing', 'undid a planned plan change'],
  'billing.renewal_stopped': ['billing', 'cancelled the plan'],
  'billing.renewal_resumed': ['billing', 'kept the plan after cancelling it'],
  'billing.payment_disputed': ['billing', 'reported a disputed payment'],
  'billing.started': ['billing', 'started a plan'],
  'billing.plan_changed': ['billing', 'moved to another plan'],
  'billing.payment_failed': ['billing', 'had a payment that failed'],
  'billing.recovered': ['billing', 'paid, and the plan is active again'],
  'billing.ended': ['billing', 'ended the plan'],
  'billing.trial_ended': ['billing', 'ended the trial'],
  'credits.granted': ['billing', 'added credits'],
  'credits.revoked': ['billing', 'removed credits after a refund'],

  'credits.adjusted': ['support', 'adjusted the credits'],
  'entitlement.override_granted': ['support', 'set a custom limit'],
  'entitlement.override_ended': ['support', 'ended a custom limit'],
  'workspace.standing_changed': ['support', 'changed the sending standing'],
  'killswitch.set': ['support', 'turned a kill switch on'],
  'killswitch.cleared': ['support', 'turned a kill switch off'],
  'support.started': ['support', 'opened the workspace for support'],
  'support.write_enabled': ['support', 'allowed changes for 10 minutes'],
  'support.ended': ['support', 'left the workspace'],
  'admin.mfa_enabled': ['support', 'set up two-step sign-in'],
  'admin.mfa_verified': ['support', 'passed two-step sign-in'],
  'admin.mfa_failed': ['support', 'entered a wrong two-step code'],
  'admin.mfa_codes_renewed': ['support', 'made new recovery codes'],
  'admin.mfa_reset': ['support', 'reset two-step sign-in on the server'],
} as const satisfies Record<string, readonly [AuditGroup, string]>;

export type AuditAction = keyof typeof AUDIT_ACTIONS;
export const AUDIT_ACTION_KEYS = Object.keys(AUDIT_ACTIONS) as [AuditAction, ...AuditAction[]];

/** Actions of the platform log: what Super Admins did, wherever it applied. */
export const PLATFORM_AUDIT_ACTIONS = AUDIT_ACTION_KEYS.filter(
  (a) => AUDIT_ACTIONS[a][0] === 'support',
);
/** Rows without a workspace that belong in the log of every workspace the person is in. */
export const SIGN_IN_AUDIT_ACTIONS = [
  'auth.login_succeeded',
  'auth.login_failed',
  'auth.account_locked',
] as const satisfies readonly AuditAction[];

export const isAuditAction = (a: string): a is AuditAction => Object.hasOwn(AUDIT_ACTIONS, a);
/** Old rows may hold an action that no longer exists. */
export const auditText = (action: string): string =>
  isAuditAction(action) ? AUDIT_ACTIONS[action][1] : action.replaceAll(/[._]/g, ' ');

const day = z.iso.date();
export const AuditLogQuerySchema = z.object({
  group: z.enum(AUDIT_GROUP_KEYS).optional(),
  /** A member, or `support` / `system`. */
  actor: z.union([z.uuid(), z.enum(['support', 'system'])]).optional(),
  /** Whole days in the workspace's time zone, both included. */
  from: day.optional(),
  to: day.optional(),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type AuditLogQuery = z.infer<typeof AuditLogQuerySchema>;

export const AuditLogItemSchema = z.object({
  id: z.uuid(),
  at: z.iso.datetime(),
  /** The name is null for the system and for deleted accounts. Support is never named. */
  actor: z.object({ kind: z.enum(['USER', 'SUPPORT', 'SYSTEM']), name: z.string().nullable() }),
  action: z.string(),
  text: z.string(),
  /** Counts, codes or the reason Support gave. Never personal data. */
  detail: z.string().nullable(),
});
export type AuditLogItem = z.infer<typeof AuditLogItemSchema>;

export const AuditLogPageSchema = z.object({
  data: z.array(AuditLogItemSchema),
  nextCursor: z.string().nullable(),
});
export type AuditLogPage = z.infer<typeof AuditLogPageSchema>;
