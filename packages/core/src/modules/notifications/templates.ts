import { type EmailTemplate, SUPPORT_RULES } from '@lga/contracts';
import { APP_NAME } from '@lga/shared';

export interface TemplateData {
  name?: string | null;
  link?: string;
  workspaceName?: string;
  inviterName?: string | null;
  roleLabel?: string;
  /** Masked address (e.g. `o•••@acme.test`) for change notices. Never the full address. */
  maskedEmail?: string;
  /** Display name of a sign-in provider ("Google", "Microsoft"). */
  providerLabel?: string;
  /** `mailbox.attention`: the user's own mailbox address, its status label and reason. */
  mailboxAddress?: string;
  statusLabel?: string;
  reasonText?: string | null;
  /** `campaign.*`: the campaign name, the requester or decider, the decision and its comment. */
  campaignName?: string;
  personName?: string | null;
  approved?: boolean;
  comment?: string | null;
  /** `campaign.lead_run_*`: Quick start or refill, and what the run did (ADR-0064). */
  refill?: boolean;
  summaryLines?: string[];
  /** `billing.*_ended`: not the first notice. */
  reminder?: boolean;
  /** `usage.*`: "2,400 of 3,000 emails sent.", and whether the limit is the trial's. */
  usageText?: string | null;
  trial?: boolean;
  /** `billing.payment_failed`: the last day everything works. */
  dateText?: string;
  /** `reply.digest`: how many replies are open, and the first of them (ADR-0067). */
  count?: number;
  items?: Array<{ label: string; link: string }>;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]!);
}

interface Content {
  subject: string;
  paragraphs: string[];
  /** A linked list between the paragraphs and the button. */
  items?: Array<{ label: string; link: string }>;
  /** Paragraphs after the list. */
  after?: string[];
  action?: { label: string; link: string };
  footer?: string;
}

function content(template: EmailTemplate, d: TemplateData): Content {
  const hello = d.name ? `Hi ${d.name},` : 'Hi,';
  switch (template) {
    case 'auth.verify_email':
      return {
        subject: `Confirm your email for ${APP_NAME}`,
        paragraphs: [hello, 'Confirm your email address to finish setting up your account.'],
        action: { label: 'Confirm email', link: d.link! },
        footer: 'This link expires in 24 hours. If you did not sign up, you can ignore this email.',
      };
    case 'auth.signup_existing':
      return {
        subject: `Someone tried to sign up with your email`,
        paragraphs: [
          hello,
          `Someone tried to create a ${APP_NAME} account with this email address, which already has an account.`,
          'If that was you, sign in instead. If you forgot your password, you can reset it.',
        ],
        action: { label: 'Reset password', link: d.link! },
        footer: 'If it was not you, no action is needed. Your account is unchanged.',
      };
    case 'auth.password_reset':
      return {
        subject: `Reset your ${APP_NAME} password`,
        paragraphs: [hello, 'We received a request to reset your password.'],
        action: { label: 'Choose a new password', link: d.link! },
        footer:
          'This link expires in 30 minutes and works once. If you did not ask for it, ignore this email.',
      };
    case 'auth.password_changed':
      return {
        subject: `Your ${APP_NAME} password was changed`,
        paragraphs: [
          hello,
          'Your password was just changed and every device was signed out.',
          'If you did not do this, reset your password immediately and contact support.',
        ],
        action: { label: 'Reset password', link: d.link! },
      };
    case 'auth.new_device':
      return {
        subject: `New sign-in to your ${APP_NAME} account`,
        paragraphs: [
          hello,
          'Your account was just signed in to from a device or location we have not seen recently.',
          'If this was you, no action is needed. If not, reset your password and sign out other sessions.',
        ],
        action: { label: 'Reset password', link: d.link! },
      };
    case 'auth.account_locked':
      return {
        subject: `Sign-in to your ${APP_NAME} account is paused`,
        paragraphs: [
          hello,
          'There were many failed sign-in attempts on your account, so sign-in is paused for one hour.',
          'Resetting your password unlocks the account right away.',
        ],
        action: { label: 'Reset password', link: d.link! },
      };
    case 'auth.mfa_enabled':
      return {
        subject: `Two-step sign-in is on for your ${APP_NAME} account`,
        paragraphs: [
          hello,
          'An authenticator app was just set up for your Super Admin account. The admin console now asks for its codes.',
          'If you did not do this, reset your password immediately.',
        ],
        action: { label: 'Reset password', link: d.link! },
      };
    case 'auth.mfa_reset':
      return {
        subject: `Two-step sign-in was reset for your ${APP_NAME} account`,
        paragraphs: [
          hello,
          'The authenticator app and recovery codes of your Super Admin account were removed on the server, and every device was signed out.',
          'Set up an authenticator app again the next time you open the admin console. If you did not expect this, reset your password immediately.',
        ],
        action: { label: 'Reset password', link: d.link! },
      };
    case 'auth.mfa_recovery_used':
      return {
        subject: `A recovery code was used on your ${APP_NAME} account`,
        paragraphs: [
          hello,
          'The admin console was just opened with one of your recovery codes instead of the authenticator app. That code no longer works.',
          'If this was not you, reset your password immediately.',
        ],
        action: { label: 'Reset password', link: d.link! },
      };
    case 'auth.email_change_verify':
      return {
        subject: `Confirm your new email for ${APP_NAME}`,
        paragraphs: [
          hello,
          `Confirm this address to use it for your ${APP_NAME} account. Until you do, your current address stays active.`,
        ],
        action: { label: 'Confirm new email', link: d.link! },
        footer: 'This link expires in 24 hours. If you did not ask for this, ignore this email.',
      };
    case 'auth.email_changed':
      return {
        subject: `Your ${APP_NAME} email address was changed`,
        paragraphs: [
          hello,
          `The email address on your account was changed to ${d.maskedEmail ?? 'a new address'}.`,
          'If you did not do this, undo the change: every device will be signed out and your account goes back to this address.',
        ],
        action: { label: 'This was not me', link: d.link! },
        footer: 'This link works for 7 days.',
      };
    case 'auth.identity_link':
      return {
        subject: `Confirm signing in to ${APP_NAME} with ${d.providerLabel ?? 'a new account'}`,
        paragraphs: [
          hello,
          `Someone tried to sign in to your ${APP_NAME} account with ${d.providerLabel ?? 'another account'}. Confirm it was you to connect it.`,
          'If this was not you, ignore this email: nothing changes.',
        ],
        action: { label: `Connect ${d.providerLabel ?? 'account'}`, link: d.link! },
        footer: 'This link expires in 24 hours and works once.',
      };
    case 'mailbox.attention':
      return {
        subject: `Your mailbox ${d.mailboxAddress ?? ''} needs attention`,
        paragraphs: [
          hello,
          `The mailbox ${d.mailboxAddress ?? ''} in ${d.workspaceName ?? 'your workspace'} is now: ${d.statusLabel ?? 'not sending'}.`,
          ...(d.reasonText ? [d.reasonText] : []),
          'No emails are sent from it until it is fixed. Other mailboxes keep sending.',
        ],
        action: { label: 'Open mailboxes', link: d.link! },
      };
    case 'campaign.launch_requested':
      return {
        subject: `Launch request: ${d.campaignName ?? 'a campaign'}`,
        paragraphs: [
          hello,
          `${d.personName ?? 'A teammate'} asked to launch the campaign "${d.campaignName ?? ''}" in ${d.workspaceName ?? 'your workspace'}.`,
          'Review the leads, sequence and launch checks, then approve or reject it.',
        ],
        action: { label: 'Review launch request', link: d.link! },
      };
    case 'campaign.launch_decided':
      return {
        subject: d.approved
          ? `Approved: ${d.campaignName ?? 'your campaign'}`
          : `Changes requested: ${d.campaignName ?? 'your campaign'}`,
        paragraphs: [
          hello,
          d.approved
            ? `${d.personName ?? 'An admin'} approved the campaign "${d.campaignName ?? ''}". It is scheduled or running now.`
            : `${d.personName ?? 'An admin'} sent the campaign "${d.campaignName ?? ''}" back to Draft.`,
          ...(d.comment ? [`Comment: ${d.comment}`] : []),
        ],
        action: { label: 'Open campaign', link: d.link! },
      };
    case 'campaign.drafts_out_of_credits':
      return {
        subject: `Drafts paused: out of credits`,
        paragraphs: [
          hello,
          `Writing drafts for the campaign "${d.campaignName ?? ''}" in ${d.workspaceName ?? 'your workspace'} stopped because the workspace is out of credits.`,
          'Drafts resume automatically when credits are added.',
        ],
        action: { label: 'Buy credits', link: d.link! },
      };
    case 'campaign.auto_paused':
      return {
        subject: `Campaign paused: ${d.campaignName ?? 'a campaign'}`,
        paragraphs: [
          hello,
          `The campaign "${d.campaignName ?? ''}" in ${d.workspaceName ?? 'your workspace'} was paused automatically: ${d.statusLabel ?? 'it needs attention'}.`,
          ...(d.reasonText ? [d.reasonText] : []),
          'No emails are sent from this campaign while it is paused.',
        ],
        action: { label: 'Open campaign', link: d.link! },
      };
    case 'campaign.lead_run_done':
      return {
        subject: d.refill
          ? `New leads added: ${d.campaignName ?? 'your campaign'}`
          : `Your campaign is ready for review: ${d.campaignName ?? ''}`,
        paragraphs: [
          hello,
          d.refill
            ? `Lead refill found new leads for the campaign "${d.campaignName ?? ''}" in ${d.workspaceName ?? 'your workspace'}.`
            : `Quick start finished preparing the campaign "${d.campaignName ?? ''}" in ${d.workspaceName ?? 'your workspace'}.`,
          ...(d.summaryLines ?? []),
          'Nothing is sent until the drafts are approved.',
        ],
        action: { label: 'Review drafts', link: d.link! },
      };
    case 'campaign.lead_run_failed':
      return {
        subject: d.refill
          ? `Lead refill stopped: ${d.campaignName ?? 'your campaign'}`
          : `Quick start didn't finish: ${d.campaignName ?? ''}`,
        paragraphs: [
          hello,
          d.refill
            ? `Lead refill for the campaign "${d.campaignName ?? ''}" in ${d.workspaceName ?? 'your workspace'} didn't finish.`
            : `Preparing the campaign "${d.campaignName ?? ''}" in ${d.workspaceName ?? 'your workspace'} didn't finish.`,
          ...(d.reasonText ? [d.reasonText] : []),
          ...(d.summaryLines ?? []),
        ],
        action: { label: 'Open campaign', link: d.link! },
      };
    case 'campaign.lead_refill_stopped':
      return {
        subject: `Lead refill turned off: ${d.campaignName ?? 'your campaign'}`,
        paragraphs: [
          hello,
          `Lead refill for the campaign "${d.campaignName ?? ''}" in ${d.workspaceName ?? 'your workspace'} turned itself off.`,
          ...(d.reasonText ? [d.reasonText] : []),
          'The campaign keeps sending to the leads it has. Turn refill on again from the campaign page.',
        ],
        action: { label: 'Open campaign', link: d.link! },
      };
    case 'reply.needs_response':
      return {
        subject: `New reply to answer: ${d.statusLabel ?? 'a prospect wrote back'}`,
        paragraphs: [
          hello,
          `A prospect answered your outreach in ${d.workspaceName ?? 'your workspace'}. The reply is marked "${d.statusLabel ?? 'Needs an answer'}" and is waiting in the inbox.`,
          'Their sequence has stopped, so no more automatic emails go to them.',
        ],
        action: { label: 'Open the reply', link: d.link! },
      };
    case 'reply.digest': {
      const n = d.count ?? 0;
      return {
        subject: `${n} ${n === 1 ? 'reply needs' : 'replies need'} your attention`,
        paragraphs: [
          hello,
          `${n === 1 ? 'This reply is' : 'These replies are'} waiting in ${d.workspaceName ?? 'your workspace'}:`,
        ],
        items: d.items ?? [],
        after: d.summaryLines ?? [],
        action: { label: 'Open the inbox', link: d.link! },
        footer: 'You get this once a day. You can turn it off in your profile.',
      };
    }
    case 'workspace.standing_changed':
      return {
        subject: `Sending standing for ${d.workspaceName ?? 'your workspace'}: ${d.statusLabel ?? ''}`,
        paragraphs: [
          hello,
          `The sending standing of ${d.workspaceName ?? 'your workspace'} is now: ${d.statusLabel ?? ''}.`,
          ...(d.reasonText ? [`Reason: ${d.reasonText}`] : []),
          ...(d.comment ? [d.comment] : []),
        ],
        action: { label: 'Open campaigns', link: d.link! },
        footer: 'Questions about this change? Reply to this email.',
      };
    case 'support.access_started':
      return {
        subject: `Support opened ${d.workspaceName ?? 'your workspace'}`,
        paragraphs: [
          hello,
          `Our support team opened ${d.workspaceName ?? 'your workspace'} to help you. Access ends by itself after ${SUPPORT_RULES.sessionMinutes} minutes.`,
          ...(d.reasonText ? [`Reason: ${d.reasonText}`] : []),
          'Support can look at your workspace and correct settings or records. It can never send emails, use credits, export data or change members and mailboxes.',
          'Everything Support changes is listed in your audit log.',
        ],
        action: { label: 'Open the audit log', link: d.link! },
        footer: 'Did you not expect this? Reply to this email.',
      };
    case 'billing.trial_ended':
      return {
        subject: d.reminder
          ? `Your ${APP_NAME} workspace is still read-only`
          : `Your ${APP_NAME} trial has ended`,
        paragraphs: [
          hello,
          `The trial of ${d.workspaceName ?? 'your workspace'} has ended, so the workspace is read-only: you can view and export everything, but nothing is sent and no credits are used.`,
          'Choose a plan to continue where you left off.',
        ],
        action: { label: 'Choose a plan', link: d.link! },
      };
    case 'billing.plan_ended':
      return {
        subject: d.reminder
          ? `${d.workspaceName ?? 'Your workspace'} is still read-only`
          : `The plan for ${d.workspaceName ?? 'your workspace'} has ended`,
        paragraphs: [
          hello,
          `The plan for ${d.workspaceName ?? 'your workspace'} has ended, so the workspace is read-only: you can view and export everything, but nothing is sent and no credits are used.`,
          'Choose a plan at any time to continue where you left off.',
        ],
        action: { label: 'Choose a plan', link: d.link! },
      };
    case 'billing.payment_failed':
      return {
        subject: `A payment for ${d.workspaceName ?? 'your workspace'} did not go through`,
        paragraphs: [
          hello,
          `We could not collect the payment for ${d.workspaceName ?? 'your workspace'}. Everything keeps working until ${d.dateText ?? 'the end of the 7-day grace period'}.`,
          'Update your card before then. After that date, campaigns pause and credits cannot be used until the payment arrives.',
        ],
        action: { label: 'Fix the payment', link: d.link! },
      };
    case 'billing.sending_paused':
      return {
        subject: `Sending is paused for ${d.workspaceName ?? 'your workspace'}`,
        paragraphs: [
          hello,
          `The plan for ${d.workspaceName ?? 'your workspace'} is still not paid, so campaigns are paused and credits cannot be used. Replies, unsubscribes and bounces are still processed.`,
          'Once the payment arrives, the campaigns we paused resume by themselves.',
        ],
        action: { label: 'Fix the payment', link: d.link! },
      };
    case 'credits.low':
      return {
        subject: `Credits are running low in ${d.workspaceName ?? 'your workspace'}`,
        paragraphs: [
          hello,
          `More than 80% of the credits of ${d.workspaceName ?? 'your workspace'} are used. Without credits, email checks, AI drafts and research stop. Replies and unsubscribes keep working.`,
        ],
        action: { label: 'See credits', link: d.link! },
      };
    case 'usage.emails_low':
      return {
        subject: `Emails are running low in ${d.workspaceName ?? 'your workspace'}`,
        paragraphs: [
          hello,
          `${d.usageText ?? 'More than 80% of the emails in your plan are sent.'} When all are sent, campaigns pause${d.trial ? ' until you choose a plan' : ' until next month or an upgrade'}.`,
        ],
        action: { label: 'See your plan', link: d.link! },
      };
    case 'usage.emails_reached':
      return {
        subject: `Campaigns are paused in ${d.workspaceName ?? 'your workspace'}: email limit reached`,
        paragraphs: [
          hello,
          `${d.usageText ?? 'All emails in your plan are sent.'} Campaigns in ${d.workspaceName ?? 'your workspace'} are paused. Replies are still received, and you can still answer them.`,
          d.trial
            ? 'Choose a plan and the campaigns resume by themselves.'
            : 'They resume by themselves next month, or as soon as you upgrade.',
        ],
        action: { label: d.trial ? 'Choose a plan' : 'See your plan', link: d.link! },
      };
    case 'usage.contacts_high':
      return {
        subject: `Contact storage is almost full in ${d.workspaceName ?? 'your workspace'}`,
        paragraphs: [
          hello,
          `${d.usageText ?? 'More than 90% of the contacts your plan can store are used.'} When it is full, searches and imports stop adding contacts. Nothing you have is deleted.`,
          'Delete contacts you no longer need, or upgrade.',
        ],
        action: { label: 'See your plan', link: d.link! },
      };
    case 'admin.workspace_flagged':
      return {
        subject: `Workspace flagged: ${d.workspaceName ?? ''}`,
        paragraphs: [
          hello,
          `The workspace ${d.workspaceName ?? ''} was flagged automatically and its standing is now ${d.statusLabel ?? 'Warning'}.`,
          ...(d.reasonText ? [`Reason: ${d.reasonText}`] : []),
          'Review it on the Standing page of the admin console.',
        ],
      };
    case 'workspace.invitation':
      return {
        subject: `${d.inviterName ?? 'A teammate'} invited you to ${d.workspaceName} on ${APP_NAME}`,
        paragraphs: [
          'Hi,',
          `${d.inviterName ?? 'A teammate'} invited you to join ${d.workspaceName} as ${d.roleLabel}.`,
        ],
        action: { label: 'Accept invitation', link: d.link! },
        footer:
          'This invitation expires in 7 days. If you were not expecting it, you can ignore this email.',
      };
  }
}

/** Plain-text and HTML versions. All variables are escaped in HTML. */
export function renderEmail(template: EmailTemplate, data: TemplateData): RenderedEmail {
  const c = content(template, data);
  const text = [
    ...c.paragraphs,
    ...(c.items?.length ? [c.items.map((i) => `- ${i.label}\n  ${i.link}`).join('\n')] : []),
    ...(c.after ?? []),
    ...(c.action ? [`${c.action.label}: ${c.action.link}`] : []),
    ...(c.footer ? [c.footer] : []),
    `- ${APP_NAME}`,
  ].join('\n\n');
  const html = [
    '<!doctype html><html><body style="font-family:system-ui,sans-serif;line-height:1.5;color:#171717">',
    ...c.paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`),
    ...(c.items?.length
      ? [
          `<ul>${c.items
            .map((i) => `<li><a href="${escapeHtml(i.link)}">${escapeHtml(i.label)}</a></li>`)
            .join('')}</ul>`,
        ]
      : []),
    ...(c.after ?? []).map((p) => `<p>${escapeHtml(p)}</p>`),
    ...(c.action
      ? [
          `<p><a href="${escapeHtml(c.action.link)}" style="display:inline-block;padding:10px 16px;background:#171717;color:#fff;border-radius:6px;text-decoration:none">${escapeHtml(c.action.label)}</a></p>`,
          `<p style="font-size:12px;color:#525252">Or paste this link into your browser: ${escapeHtml(c.action.link)}</p>`,
        ]
      : []),
    ...(c.footer ? [`<p style="font-size:12px;color:#525252">${escapeHtml(c.footer)}</p>`] : []),
    '</body></html>',
  ].join('');
  // Defense in depth against header injection: subjects never contain control characters.
  return { subject: c.subject.replace(/\p{Cc}+/gu, ' '), text, html };
}
