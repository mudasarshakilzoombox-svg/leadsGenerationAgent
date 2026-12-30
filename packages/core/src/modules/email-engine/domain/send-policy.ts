// SendPolicy (07 §4.1, SP-01 to SP-13, ADR-0060): the deterministic last-mile checks that run in
// the same process immediately before every outreach send, on state read fresh from PostgreSQL.
// Pure. The first failing check wins; the order is the table's. An allowed send carries a brand
// that only this file creates, so the OutboundSender cannot be handed a hand-made "allow".

export type SendCheckId =
  | 'SP-01'
  | 'SP-02'
  | 'SP-03'
  | 'SP-04'
  | 'SP-05'
  | 'SP-06'
  | 'SP-07'
  | 'SP-08'
  | 'SP-09'
  | 'SP-10'
  | 'SP-11'
  | 'SP-12'
  | 'SP-13';

export type SendBlockReason =
  | 'WORKSPACE_BLOCKED'
  | 'KILL_SWITCH'
  | 'NOT_ACTIVE'
  | 'REPLIED'
  | 'SUPPRESSED'
  | 'EMAIL_NOT_SENDABLE'
  | 'COUNTRY_POLICY'
  | 'DRAFT_NOT_APPROVED'
  | 'FOOTER_INCOMPLETE'
  | 'MAILBOX_CAPACITY'
  | 'EMAIL_LIMIT_REACHED'
  | 'TRIAL_LIMIT'
  | 'APPROVAL_MISSING';

/**
 * A finer cause where the action depends on it:
 * - SP-01: `SUSPENDED` (the campaign pauses until the standing changes, ADR-0062);
 * - SP-02: `GLOBAL`, `WORKSPACE`, `MAILBOX` (which switch);
 * - SP-06: `STALE` (re-verify, then send), `CATCH_ALL_CAP` (wait for tomorrow), `NOT_SENDABLE`;
 * - SP-10: `NOT_CONNECTED`, `DAILY_CAP`, `OUTSIDE_WINDOW`;
 * - SP-12: `TOTAL`, `DAY`.
 */
export type SendBlockDetail =
  | 'SUSPENDED'
  /** The plan is not paid: read-only, or past due after its grace period. */
  | 'UNPAID'
  | 'GLOBAL'
  | 'WORKSPACE'
  | 'MAILBOX'
  | 'STALE'
  | 'CATCH_ALL_CAP'
  | 'NOT_SENDABLE'
  | 'NOT_CONNECTED'
  | 'DAILY_CAP'
  | 'OUTSIDE_WINDOW'
  | 'TOTAL'
  | 'DAY'
  | null;

export interface SendBlock {
  check: SendCheckId;
  reason: SendBlockReason;
  detail: SendBlockDetail;
}

export type EmailStatusValue =
  | 'UNVERIFIED'
  | 'NOT_FOUND'
  | 'VALID'
  | 'CATCH_ALL'
  | 'UNKNOWN'
  | 'INVALID'
  | 'DISPOSABLE'
  | 'ROLE';

/** Everything the checks read, loaded fresh in the send transaction. */
export interface SendSnapshot {
  now: Date;
  /** SP-01 */
  workspace: {
    status: 'TRIALING' | 'ACTIVE' | 'PAST_DUE' | 'READ_ONLY' | 'PENDING_DELETION' | 'CLOSED';
    standing: 'GOOD' | 'WARNING' | 'RESTRICTED' | 'SUSPENDED';
    trialEndsAt: Date | null;
    pastDueGraceOver: boolean;
  };
  /** SP-02: true = that switch stops sending. */
  killSwitches: { global: boolean; workspace: boolean; mailbox: boolean };
  /** SP-03 */
  campaignActive: boolean;
  enrollmentActive: boolean;
  /** SP-04: an inbound reply on the thread or from the contact since enrollment. */
  replied: boolean;
  /** SP-05: the address hash or its domain is on the suppression list. */
  suppressed: boolean;
  /** SP-06 */
  email: {
    status: EmailStatusValue;
    verifiedAt: Date | null;
    /** The campaign accepts catch-all addresses (CAM-02). */
    allowCatchAll: boolean;
    /** Catch-all sends today have reached 10% of the campaign's daily volume. */
    catchAllCapReached: boolean;
    /** How long a check stays valid (ENR-02: 60 days). */
    freshDays: number;
  };
  /** SP-07: the country policy result for this recipient. */
  countryPolicy: 'ALLOWED' | 'BLOCKED' | 'NEEDS_ATTESTATION';
  /** SP-08 */
  draft: { approved: boolean; contentUnchanged: boolean; factsPresent: boolean };
  /** SP-09 */
  footer: { physicalAddress: boolean; privacyNoticeUrl: boolean };
  /** SP-10 */
  mailbox: { connected: boolean; sentToday: number; dailyCap: number; inWindow: boolean };
  /** SP-11 and SP-12: the allowance check under the workspace's allowance lock. */
  allowance: { ok: true } | { ok: false; limit: 'TOTAL' | 'MONTH' | 'DAY' };
  trialing: boolean;
  /** SP-13: launch approval applies (setting ON and a Member created the campaign) and is met. */
  approval: { required: boolean; satisfied: boolean };
}

declare const allowedBrand: unique symbol;
/** Proof that SendPolicy passed for one send. Only the functions of this file make one. */
export interface AllowedSend {
  readonly [allowedBrand]: true;
  readonly evaluatedAt: Date;
}

export type SendPolicyResult = { ok: true; allowed: AllowedSend } | { ok: false; block: SendBlock };

const DAY_MS = 24 * 60 * 60 * 1000;

type Check = (s: SendSnapshot) => SendBlock | null;

const block = (check: SendCheckId, reason: SendBlockReason, detail: SendBlockDetail = null) => ({
  check,
  reason,
  detail,
});

export const SEND_CHECKS: readonly [SendCheckId, Check][] = [
  [
    'SP-01',
    ({ workspace: w, now }) => {
      const trialOver = w.status === 'TRIALING' && w.trialEndsAt !== null && w.trialEndsAt <= now;
      const statusOk =
        (w.status === 'TRIALING' && !trialOver) ||
        w.status === 'ACTIVE' ||
        (w.status === 'PAST_DUE' && !w.pastDueGraceOver);
      if (w.standing === 'SUSPENDED') return block('SP-01', 'WORKSPACE_BLOCKED', 'SUSPENDED');
      if (statusOk) return null;
      const unpaid = w.status === 'PAST_DUE' || w.status === 'READ_ONLY';
      return block('SP-01', 'WORKSPACE_BLOCKED', unpaid ? 'UNPAID' : null);
    },
  ],
  [
    'SP-02',
    ({ killSwitches: k }) => {
      if (k.global) return block('SP-02', 'KILL_SWITCH', 'GLOBAL');
      if (k.workspace) return block('SP-02', 'KILL_SWITCH', 'WORKSPACE');
      return k.mailbox ? block('SP-02', 'KILL_SWITCH', 'MAILBOX') : null;
    },
  ],
  ['SP-03', (s) => (s.campaignActive && s.enrollmentActive ? null : block('SP-03', 'NOT_ACTIVE'))],
  ['SP-04', (s) => (s.replied ? block('SP-04', 'REPLIED') : null)],
  ['SP-05', (s) => (s.suppressed ? block('SP-05', 'SUPPRESSED') : null)],
  [
    'SP-06',
    ({ email: e, now }) => {
      const fresh =
        e.verifiedAt !== null && now.getTime() - e.verifiedAt.getTime() <= e.freshDays * DAY_MS;
      if (e.status === 'VALID') {
        return fresh ? null : block('SP-06', 'EMAIL_NOT_SENDABLE', 'STALE');
      }
      if (e.status === 'CATCH_ALL') {
        if (!e.allowCatchAll) return block('SP-06', 'EMAIL_NOT_SENDABLE', 'NOT_SENDABLE');
        if (!fresh) return block('SP-06', 'EMAIL_NOT_SENDABLE', 'STALE');
        return e.catchAllCapReached ? block('SP-06', 'EMAIL_NOT_SENDABLE', 'CATCH_ALL_CAP') : null;
      }
      // Never checked, or the verifier could not tell: check (again) before sending.
      if (e.status === 'UNVERIFIED' || e.status === 'UNKNOWN') {
        return block('SP-06', 'EMAIL_NOT_SENDABLE', 'STALE');
      }
      return block('SP-06', 'EMAIL_NOT_SENDABLE', 'NOT_SENDABLE');
    },
  ],
  ['SP-07', (s) => (s.countryPolicy === 'ALLOWED' ? null : block('SP-07', 'COUNTRY_POLICY'))],
  [
    'SP-08',
    ({ draft: d }) =>
      d.approved && d.contentUnchanged && d.factsPresent
        ? null
        : block('SP-08', 'DRAFT_NOT_APPROVED'),
  ],
  [
    'SP-09',
    ({ footer: f }) =>
      f.physicalAddress && f.privacyNoticeUrl ? null : block('SP-09', 'FOOTER_INCOMPLETE'),
  ],
  [
    'SP-10',
    ({ mailbox: m }) => {
      if (!m.connected) return block('SP-10', 'MAILBOX_CAPACITY', 'NOT_CONNECTED');
      if (m.sentToday >= m.dailyCap) return block('SP-10', 'MAILBOX_CAPACITY', 'DAILY_CAP');
      return m.inWindow ? null : block('SP-10', 'MAILBOX_CAPACITY', 'OUTSIDE_WINDOW');
    },
  ],
  [
    'SP-11',
    ({ allowance: a }) =>
      !a.ok && a.limit === 'MONTH' ? block('SP-11', 'EMAIL_LIMIT_REACHED') : null,
  ],
  [
    'SP-12',
    ({ allowance: a }) =>
      !a.ok && (a.limit === 'TOTAL' || a.limit === 'DAY')
        ? block('SP-12', 'TRIAL_LIMIT', a.limit)
        : null,
  ],
  [
    'SP-13',
    ({ approval: a }) => (!a.required || a.satisfied ? null : block('SP-13', 'APPROVAL_MISSING')),
  ],
];

/**
 * What a person's own reply in the inbox needs (07 §4.2, INB-04, ADR-0066): the workspace may
 * send, no kill switch, the address is not suppressed and the mailbox is connected. Campaign
 * rules (window, caps, allowance, drafts, footer) do not apply to a one-to-one answer.
 */
export interface ReplySnapshot {
  now: Date;
  workspace: SendSnapshot['workspace'];
  killSwitches: SendSnapshot['killSwitches'];
  suppressed: boolean;
  mailboxConnected: boolean;
}

export const REPLY_CHECKS = ['SP-01', 'SP-02', 'SP-05', 'SP-10'] as const;

export function evaluateReplyPolicy(snapshot: ReplySnapshot): SendPolicyResult {
  // The campaign's own checks, on the parts they read; SP-10 without the cap and the window.
  const facts = {
    now: snapshot.now,
    workspace: snapshot.workspace,
    killSwitches: snapshot.killSwitches,
    suppressed: snapshot.suppressed,
    mailbox: { connected: snapshot.mailboxConnected, sentToday: 0, dailyCap: 1, inWindow: true },
  } as SendSnapshot;
  for (const [id, check] of SEND_CHECKS) {
    if (!(REPLY_CHECKS as readonly string[]).includes(id)) continue;
    const failed = check(facts);
    if (failed) return { ok: false, block: failed };
  }
  return { ok: true, allowed: { evaluatedAt: snapshot.now } as AllowedSend };
}

export function evaluateSendPolicy(snapshot: SendSnapshot): SendPolicyResult {
  for (const [, check] of SEND_CHECKS) {
    const failed = check(snapshot);
    if (failed) return { ok: false, block: failed };
  }
  return { ok: true, allowed: { evaluatedAt: snapshot.now } as AllowedSend };
}
