import type { LaunchCheck, LaunchCheckId } from '@lga/contracts';
import { combinedDailyCapacity } from './rotation.js';

/**
 * Launch checks (APR-03, ARCHITECTURE §7.6, ADR-0058), pure. The launch service gathers the
 * facts; this decides each check. A FAIL on a blocking check disables Launch, Submit for approval
 * and Approve. Credit amounts are in the same unit throughout (the caller uses milli-credits).
 */
export type LaunchSender = {
  /** `inbox_connections.status`; only CONNECTED mailboxes can send. */
  status: string;
  /** Today's effective daily limit (ramp-up applied). */
  dailyLimit: number;
  /** The mailbox's sending domain; null for consumer domains managed by the provider (ADR-0053). */
  domain: {
    spf: string;
    dkim: string;
    dmarc: string;
    dmarcPolicy: string | null;
  } | null;
};

export type LaunchCheckInput = {
  footer: { physicalAddress: boolean; privacyNotice: boolean };
  workspace: {
    status: string;
    sendingStanding: string;
    /** PAST_DUE after the 7-day grace: sending is paused (10-billing §5). */
    pastDueGraceOver: boolean;
  };
  /** Live enrollments that have not started (PENDING). */
  pendingLeads: number;
  steps: number;
  sequenceProblems: number;
  autonomy: string;
  /** L0 only: steps without a subject or body template. */
  stepsMissingTemplate: number;
  senders: readonly LaunchSender[];
  campaignDailyCap: number | null;
  /** Approved first-step drafts of live enrollments. */
  step1Approved: number;
  credits: { available: number; perDraft: number };
  /** Other campaigns that count against the plan (ACTIVE + SCHEDULED, 10-billing §4). */
  activeCampaigns: { used: number; limit: number | null };
};

export type LaunchCheckResult = {
  ready: boolean;
  checks: LaunchCheck[];
  firstDayVolume: number;
};

const BLOCKED_WORKSPACE = new Set(['READ_ONLY', 'PENDING_DELETION', 'CLOSED']);
const BLOCKED_STANDING = new Set(['RESTRICTED', 'SUSPENDED']);

/** Sends the campaign can make on its first day: min(pending leads, combined capacity). */
export function firstDayVolume(input: {
  pendingLeads: number;
  senders: readonly Pick<LaunchSender, 'status' | 'dailyLimit'>[];
  campaignDailyCap: number | null;
}): number {
  const capacity = combinedDailyCapacity(
    input.senders.filter((s) => s.status === 'CONNECTED').map((s) => s.dailyLimit),
    input.campaignDailyCap,
  );
  return Math.max(0, Math.min(input.pendingLeads, capacity));
}

/** SPF, DKIM and DMARC pass; DMARC p=none passes with an advisory (ADR-0053). */
function domainAuth(domain: LaunchSender['domain']): 'PASS' | 'NONE_POLICY' | 'FAIL' {
  if (!domain) return 'PASS';
  if (domain.spf !== 'PASS' || domain.dkim !== 'PASS' || domain.dmarc !== 'PASS') return 'FAIL';
  return domain.dmarcPolicy?.toLowerCase() === 'none' ? 'NONE_POLICY' : 'PASS';
}

export function evaluateLaunchChecks(input: LaunchCheckInput): LaunchCheckResult {
  const checks: LaunchCheck[] = [];
  const add = (
    id: LaunchCheckId,
    status: LaunchCheck['status'],
    fix: LaunchCheck['fix'],
    detail: string | null = null,
    blocking = true,
  ) => checks.push({ id, status, blocking, detail, fix: status === 'PASS' ? null : fix });

  add(
    'PHYSICAL_ADDRESS',
    input.footer.physicalAddress ? 'PASS' : 'FAIL',
    'workspace-settings',
    input.footer.physicalAddress ? null : 'Every email needs your company postal address.',
  );
  add(
    'PRIVACY_NOTICE',
    input.footer.privacyNotice ? 'PASS' : 'FAIL',
    'workspace-settings',
    input.footer.privacyNotice ? null : 'Every email needs a link to your privacy notice.',
  );

  const ws = input.workspace;
  if (BLOCKED_STANDING.has(ws.sendingStanding)) {
    add('WORKSPACE_STANDING', 'FAIL', 'billing', 'Sending is restricted for this workspace.');
  } else if (
    BLOCKED_WORKSPACE.has(ws.status) ||
    (ws.status === 'PAST_DUE' && ws.pastDueGraceOver)
  ) {
    add('WORKSPACE_STANDING', 'FAIL', 'billing', 'The workspace cannot send in its current state.');
  } else if (ws.status === 'PAST_DUE' || ws.sendingStanding === 'WARNING') {
    add('WORKSPACE_STANDING', 'WARN', 'billing', 'Fix the account warning soon to keep sending.');
  } else {
    add('WORKSPACE_STANDING', 'PASS', null);
  }

  add(
    'LEADS',
    input.pendingLeads > 0 ? 'PASS' : 'FAIL',
    'campaign-leads',
    input.pendingLeads > 0 ? `${input.pendingLeads} leads ready` : 'Add at least one lead.',
  );
  add(
    'SEQUENCE',
    input.steps > 0 && input.sequenceProblems === 0 ? 'PASS' : 'FAIL',
    'campaign-sequence',
    input.steps > 0 && input.sequenceProblems === 0 ? `${input.steps} steps` : 'Fix the sequence.',
  );
  if (input.autonomy === 'L0') {
    add(
      'TEMPLATES',
      input.stepsMissingTemplate === 0 ? 'PASS' : 'FAIL',
      'campaign-sequence',
      input.stepsMissingTemplate === 0
        ? null
        : `${input.stepsMissingTemplate} steps need a subject and body template.`,
    );
  }

  add(
    'SENDERS',
    input.senders.length > 0 ? 'PASS' : 'FAIL',
    'campaign-senders',
    input.senders.length > 0 ? null : 'Pick at least one sender mailbox.',
  );
  const connected = input.senders.filter((s) => s.status === 'CONNECTED');
  add(
    'HEALTHY_MAILBOX',
    connected.length > 0 ? 'PASS' : 'FAIL',
    'channels',
    connected.length > 0 ? null : 'Reconnect or resume a sender mailbox.',
  );

  const auth = connected.map((s) => domainAuth(s.domain));
  if (connected.length === 0) {
    add('DNS_AUTH', 'FAIL', 'channels', 'No connected sender to check.');
  } else if (auth.includes('FAIL')) {
    add('DNS_AUTH', 'FAIL', 'channels', 'SPF, DKIM and DMARC must pass on every sending domain.');
  } else if (auth.includes('NONE_POLICY')) {
    add('DNS_AUTH', 'WARN', 'channels', 'DMARC is set to p=none. Consider quarantine later.');
  } else {
    add('DNS_AUTH', 'PASS', null);
  }

  const volume = firstDayVolume(input);
  const needed = input.pendingLeads > 0 ? Math.max(1, volume) : 0;
  const approvedOk = needed > 0 && input.step1Approved >= needed;
  add(
    'STEP1_DRAFTS',
    approvedOk ? 'PASS' : 'FAIL',
    'campaign-review',
    `${input.step1Approved} of ${needed} first emails approved for day one`,
  );

  // Follow-up drafts are written later and cost credits (L1); L0 templates are free.
  const followUps = Math.max(0, input.steps - 1);
  const perDraft = input.credits.perDraft;
  const firstDayNeed = followUps > 0 ? volume * perDraft : 0;
  const allNeed = input.pendingLeads * followUps * perDraft;
  if (input.credits.available < firstDayNeed) {
    add('CREDITS', 'FAIL', 'billing', 'Not enough credits for the first follow-up drafts.');
  } else if (input.credits.available < allNeed) {
    add(
      'CREDITS',
      'WARN',
      'billing',
      'Credits cover the first follow-ups but not every remaining draft.',
    );
  } else {
    add('CREDITS', 'PASS', null);
  }

  const { used, limit } = input.activeCampaigns;
  if (limit === null || used < limit) add('ACTIVE_CAMPAIGN_LIMIT', 'PASS', null);
  else checks.push(activeCampaignLimitCheck({ used, limit }));

  const ready = checks.every((c) => !(c.blocking && c.status === 'FAIL'));
  return { ready, checks, firstDayVolume: volume };
}

/** The failed check when no active-campaign slot is free (PRD §8.3, §9.1). */
export function activeCampaignLimitCheck({
  used,
  limit,
}: {
  used: number;
  limit: number;
}): LaunchCheck {
  return {
    id: 'ACTIVE_CAMPAIGN_LIMIT',
    status: 'FAIL',
    blocking: true,
    detail: `${used} of ${limit} active campaigns in use. Pause or complete one to free a slot.`,
    fix: 'campaigns',
    limit: { key: 'activeCampaigns', used, limit },
  };
}

/**
 * The launch checks that still apply when a paused campaign resumes (SND-07, ADR-0062): footer,
 * standing, a healthy sender with passing DNS and a free campaign slot. Leads, drafts, sequence
 * and credits were checked at launch, and nothing approved can change while paused
 * (`editableIn('PAUSED').config` is false), so a resume needs no new approval.
 */
export const RESUME_CHECK_IDS: readonly LaunchCheckId[] = [
  'PHYSICAL_ADDRESS',
  'PRIVACY_NOTICE',
  'WORKSPACE_STANDING',
  'HEALTHY_MAILBOX',
  'DNS_AUTH',
  'ACTIVE_CAMPAIGN_LIMIT',
];

export function evaluateResumeChecks(input: LaunchCheckInput): LaunchCheckResult {
  const all = evaluateLaunchChecks(input);
  const checks = all.checks.filter((c) => RESUME_CHECK_IDS.includes(c.id));
  return {
    ready: checks.every((c) => !(c.blocking && c.status === 'FAIL')),
    checks,
    firstDayVolume: all.firstDayVolume,
  };
}
