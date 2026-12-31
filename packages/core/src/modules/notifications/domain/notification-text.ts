import {
  CAMPAIGN_PAUSE_REASON_LABELS,
  LEAD_REFILL_STOP_LABELS,
  MAILBOX_STATUS_REASON_TEXT,
  type NotificationRefs,
  type NotificationType,
  REPLY_CATEGORY_LABELS,
  type ReplyCategory,
} from '@lga/contracts';

/** What is looked up for a list of notifications, by id. Missing means deleted or not visible. */
export interface NotificationFacts {
  campaigns: Map<string, { name: string }>;
  approvals: Map<string, { status: string; requestedBy: string | null; decidedBy: string | null }>;
  leadRuns: Map<string, { kind: string; enrolled: number; draftsQueued: number }>;
  mailboxes: Map<string, { address: string }>;
  tasks: Map<
    string,
    { conversationId: string; contactName: string | null; category: ReplyCategory | null }
  >;
  profiles: Map<string, { name: string }>;
  discoveryRuns: Map<string, { status: string; found: number }>;
  imports: Map<string, { status: string; imported: number; updated: number }>;
  supportSessions: Map<string, { reason: string }>;
}

export interface NotificationText {
  title: string;
  body: string | null;
  path: string | null;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const labelOf = (labels: Record<string, string>, code: string | undefined) =>
  code && Object.hasOwn(labels, code) ? labels[code]! : null;

const count = (n: number) => n.toLocaleString('en-US');
/** "2,400 of 3,000 emails sent." */
export function usageLine(
  refs: Pick<NotificationRefs, 'used' | 'limit'>,
  what: string,
  done: string,
): string | null {
  if (refs.used === undefined || refs.limit === undefined) return null;
  return `${count(refs.used)} of ${count(refs.limit)} ${what} ${done}.`;
}

/**
 * The words of a notification (NOT-01, ADR-0067), pure and built when it is read: nothing personal
 * is stored. What was deleted since gets a neutral text and no link.
 */
export function notificationText(
  type: NotificationType,
  refs: NotificationRefs,
  f: NotificationFacts,
): NotificationText {
  const gone = (title: string): NotificationText => ({
    title,
    body: 'It is no longer available.',
    path: null,
  });
  const campaign = refs.campaignId ? f.campaigns.get(refs.campaignId) : undefined;
  const campaignPath = `campaigns/${refs.campaignId}`;
  switch (type) {
    case 'reply.needs_response': {
      const task = refs.taskId ? f.tasks.get(refs.taskId) : undefined;
      if (!task) return gone('New reply to answer');
      return {
        title: `${task.contactName ?? 'Someone'} replied`,
        body: task.category ? REPLY_CATEGORY_LABELS[task.category] : null,
        path: `inbox?c=${task.conversationId}`,
      };
    }
    case 'campaign.launch_requested': {
      if (!campaign) return gone('Launch request');
      const by = refs.approvalId ? f.approvals.get(refs.approvalId)?.requestedBy : null;
      return {
        title: `Launch request: ${campaign.name}`,
        body: `${by ?? 'A teammate'} asks you to approve this campaign.`,
        path: 'campaigns/approvals',
      };
    }
    case 'campaign.launch_decided': {
      if (!campaign) return gone('Launch request decided');
      const approval = refs.approvalId ? f.approvals.get(refs.approvalId) : undefined;
      const who = approval?.decidedBy ?? 'An admin';
      return approval?.status === 'REJECTED'
        ? {
            title: `Changes requested: ${campaign.name}`,
            body: `${who} sent the campaign back to Draft.`,
            path: campaignPath,
          }
        : {
            title: `Approved: ${campaign.name}`,
            body: `${who} approved the launch.`,
            path: campaignPath,
          };
    }
    case 'campaign.auto_paused':
      if (!campaign) return gone('A campaign was paused');
      return {
        title: `Campaign paused: ${campaign.name}`,
        body:
          labelOf(CAMPAIGN_PAUSE_REASON_LABELS, refs.code)?.replace(/^Paused: ./, (m) =>
            m.at(-1)!.toUpperCase(),
          ) ?? null,
        path: campaignPath,
      };
    case 'campaign.drafts_out_of_credits':
      if (!campaign) return gone('Drafts paused');
      return {
        title: `Drafts paused: ${campaign.name}`,
        body: 'The workspace ran out of credits.',
        path: 'billing',
      };
    case 'campaign.lead_run_done': {
      if (!campaign) return gone('Leads ready');
      const run = refs.leadRunId ? f.leadRuns.get(refs.leadRunId) : undefined;
      return {
        title: `Leads ready: ${campaign.name}`,
        body: run
          ? `${plural(run.enrolled, 'lead')} added${
              run.draftsQueued > 0 ? `, ${plural(run.draftsQueued, 'draft')} to review` : ''
            }.`
          : null,
        path: run && run.draftsQueued > 0 ? `${campaignPath}/review` : campaignPath,
      };
    }
    case 'campaign.lead_run_failed': {
      if (!campaign) return gone('A lead run failed');
      const refill = refs.leadRunId && f.leadRuns.get(refs.leadRunId)?.kind === 'REFILL';
      return {
        title: `${refill ? 'Lead refill' : 'Quick start'} did not finish: ${campaign.name}`,
        body: 'Open the campaign to see why.',
        path: campaignPath,
      };
    }
    case 'campaign.lead_refill_stopped':
      if (!campaign) return gone('Lead refill turned off');
      return {
        title: `Lead refill turned off: ${campaign.name}`,
        body: labelOf(LEAD_REFILL_STOP_LABELS, refs.code),
        path: campaignPath,
      };
    case 'mailbox.attention': {
      const mailbox = refs.mailboxId ? f.mailboxes.get(refs.mailboxId) : undefined;
      if (!mailbox) return gone('A mailbox needed attention');
      return {
        title: `${mailbox.address} needs attention`,
        body: labelOf(MAILBOX_STATUS_REASON_TEXT, refs.code) ?? 'No emails are sent from it.',
        path: 'integrations',
      };
    }
    case 'workspace.standing_changed':
      return {
        title: `Sending standing: ${
          labelOf(
            {
              GOOD: 'Good',
              WARNING: 'Warning',
              RESTRICTED: 'Restricted',
              SUSPENDED: 'Suspended',
            },
            refs.code,
          ) ?? 'changed'
        }`,
        body:
          refs.code === 'SUSPENDED'
            ? 'All sending is stopped.'
            : refs.code === 'RESTRICTED'
              ? 'Campaigns send at half speed and none can be launched.'
              : refs.code === 'WARNING'
                ? 'Sending continues. Check your lists for bad addresses.'
                : 'Sending works normally.',
        path: 'campaigns',
      };
    case 'support.access_started': {
      const session = refs.supportSessionId
        ? f.supportSessions.get(refs.supportSessionId)
        : undefined;
      return {
        title: 'Support opened your workspace',
        body: session ? `Reason: ${session.reason}` : null,
        path: 'settings/audit-log',
      };
    }
    case 'billing.trial_ended':
      return {
        title: 'Your trial has ended',
        body: 'The workspace is read-only. Choose a plan to continue.',
        path: 'billing',
      };
    case 'billing.plan_ended':
      return {
        title: 'Your plan has ended',
        body: 'The workspace is read-only. Choose a plan to continue.',
        path: 'billing',
      };
    case 'billing.payment_failed':
      return {
        title: 'A payment did not go through',
        body: 'Update your card within 7 days to keep sending.',
        path: 'billing',
      };
    case 'billing.sending_paused':
      return {
        title: 'Sending is paused: the plan is not paid',
        body: 'Campaigns and credits work again as soon as the payment arrives.',
        path: 'billing',
      };
    case 'billing.payment_recovered':
      return {
        title: 'Payment received',
        body: 'Your plan is active. Campaigns we paused for the payment resume by themselves.',
        path: 'billing',
      };
    case 'billing.plan_changed':
      return { title: 'Your plan has changed', body: null, path: 'billing' };
    case 'billing.credits_added':
      return {
        title: 'Credits added',
        body: 'Your credit pack is ready to use for 12 months.',
        path: 'billing',
      };
    case 'credits.low':
      return {
        title: 'Credits are running low',
        body: 'More than 80% of your credits are used.',
        path: 'billing',
      };
    case 'usage.emails_low':
      return {
        title: 'Emails are running low',
        body: usageLine(refs, 'emails', 'sent'),
        path: 'billing',
      };
    case 'usage.emails_reached':
      return {
        title: 'Email limit reached: campaigns are paused',
        body:
          refs.period === 'total'
            ? 'All trial emails are sent. Choose a plan to continue.'
            : 'All emails of this month are sent. Campaigns resume next month or after an upgrade.',
        path: 'billing',
      };
    case 'usage.contacts_high':
      return {
        title: 'Your contact storage is almost full',
        body: usageLine(refs, 'contacts', 'stored'),
        path: 'billing',
      };
    case 'credits.empty':
      return {
        title: 'Out of credits',
        body: 'Actions that use credits have stopped. Replies and unsubscribes keep working.',
        path: 'billing',
      };
    case 'analysis.finished': {
      const profile = refs.businessProfileId ? f.profiles.get(refs.businessProfileId) : undefined;
      if (!profile) return gone('Website analysis finished');
      const failed = refs.code === 'FAILED';
      return {
        title: `${failed ? 'Website analysis failed' : 'Website analysis finished'}: ${profile.name}`,
        body: failed ? 'Open the business to see why.' : 'Check what we found.',
        path: `business-profiles/${refs.businessProfileId}`,
      };
    }
    case 'discovery.finished': {
      const run = refs.discoveryRunId ? f.discoveryRuns.get(refs.discoveryRunId) : undefined;
      if (!run) return gone('Lead search finished');
      return {
        title: run.status === 'FAILED' ? 'Lead search failed' : 'Lead search finished',
        body:
          run.status === 'FAILED' && run.found === 0
            ? null
            : `${plural(run.found, 'new contact')}.`,
        path: `find-leads/runs/${refs.discoveryRunId}`,
      };
    }
    case 'import.finished': {
      const batch = refs.importBatchId ? f.imports.get(refs.importBatchId) : undefined;
      if (!batch) return gone('Import finished');
      return {
        title: batch.status === 'FAILED' ? 'Import failed' : 'Import finished',
        body: `${plural(batch.imported, 'contact')} added, ${batch.updated} updated.`,
        path: `find-leads/imports/${refs.importBatchId}`,
      };
    }
  }
}
