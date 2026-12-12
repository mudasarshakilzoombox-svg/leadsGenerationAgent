import { type InboxStatusValue, MAILBOX_LIMITS, type MailboxStatusReason } from '@lga/contracts';

// Daily limits, ramp-up and status rules for mailboxes (PRD MBX-05, MBX-06, ADR-0053). Pure.

/** `inbox_connections.ramp_up`: set once at first connect; a reconnect does not restart it. */
export interface RampUp {
  startedAt: string;
  startLimit: number;
  dailyIncrement: number;
}

export function newRampUp(now: Date): RampUp {
  return {
    startedAt: now.toISOString(),
    startLimit: MAILBOX_LIMITS.rampStart,
    dailyIncrement: MAILBOX_LIMITS.rampIncrement,
  };
}

export function parseRampUp(value: unknown): RampUp | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.startedAt !== 'string' || Number.isNaN(Date.parse(v.startedAt))) return null;
  const startLimit = typeof v.startLimit === 'number' ? v.startLimit : MAILBOX_LIMITS.rampStart;
  const dailyIncrement =
    typeof v.dailyIncrement === 'number' ? v.dailyIncrement : MAILBOX_LIMITS.rampIncrement;
  return { startedAt: v.startedAt, startLimit, dailyIncrement };
}

const DAY_MS = 86_400_000;
const utcDay = (d: Date) => Math.floor(d.getTime() / DAY_MS);

/**
 * MBX-05 AC2: 5 on the day of the first connect, 3 more each UTC day after, capped by the
 * mailbox's own limit. Without a ramp-up the daily limit applies as is.
 */
export function effectiveDailyLimit(
  dailyLimit: number,
  rampUp: RampUp | null,
  now: Date,
): { limit: number; rampingUp: boolean } {
  if (!rampUp) return { limit: dailyLimit, rampingUp: false };
  const days = Math.max(0, utcDay(now) - utcDay(new Date(rampUp.startedAt)));
  const ramp = rampUp.startLimit + rampUp.dailyIncrement * days;
  return { limit: Math.max(1, Math.min(dailyLimit, ramp)), rampingUp: ramp < dailyLimit };
}

/**
 * SA-02 (owner decision 2026-12-11, ADR-0062): a RESTRICTED workspace sends at most half of each
 * mailbox's effective daily limit (at least 1). Other standings keep the full cap; SUSPENDED does
 * not send at all (SendPolicy SP-01).
 */
export function standingDailyCap(
  cap: number,
  standing: 'GOOD' | 'WARNING' | 'RESTRICTED' | 'SUSPENDED',
): number {
  return standing === 'RESTRICTED' ? Math.max(1, Math.floor(cap / 2)) : cap;
}

export type SettingsCheck =
  | { ok: true; highLimitAcknowledged: boolean }
  | { ok: false; code: 'HIGH_LIMIT_NOT_ACKNOWLEDGED' | 'LIMIT_TOO_HIGH' };

/**
 * MBX-05 AC3: a new daily limit above 50 needs the deliverability warning acknowledged.
 * Above 100 is never allowed. An unchanged limit needs nothing.
 */
export function checkSettings(
  currentDailyLimit: number,
  patch: { dailyLimit?: number | undefined; acknowledgeHighLimit?: boolean | undefined },
): SettingsCheck {
  const next = patch.dailyLimit;
  if (next === undefined || next === currentDailyLimit) {
    return { ok: true, highLimitAcknowledged: false };
  }
  if (next > MAILBOX_LIMITS.hardMaxDaily) return { ok: false, code: 'LIMIT_TOO_HIGH' };
  if (next > MAILBOX_LIMITS.softMaxDaily) {
    return patch.acknowledgeHighLimit === true
      ? { ok: true, highLimitAcknowledged: true }
      : { ok: false, code: 'HIGH_LIMIT_NOT_ACKNOWLEDGED' };
  }
  return { ok: true, highLimitAcknowledged: false };
}

/** Bounce-rate auto-pause (MBX-06 AC2, 07 §8): above 5% hard bounces over 7 days, from 20 sends. */
export const BOUNCE_PAUSE = { minSends: 20, maxRate: 0.05, windowDays: 7 } as const;

export function bounceRate(sent: number, hardBounces: number): number | null {
  if (sent < BOUNCE_PAUSE.minSends) return null;
  return hardBounces / sent;
}

/** Throttle pauses last 24 hours, then the mailbox resumes on its own (07 §4.3). */
export const THROTTLE_PAUSE_MS = 24 * 60 * 60 * 1000;

export interface MailboxState {
  status: InboxStatusValue;
  statusReason: MailboxStatusReason | null;
  /** From `health.pausedUntil`, for throttle pauses. */
  pausedUntil: Date | null;
}

export type MailboxEvent =
  /** The provider rejected the saved credentials (SMTP 535, IMAP NO LOGIN, invalid_grant). */
  | { type: 'AUTH_FAILED' }
  /** A recheck could not reach the server or set up TLS; the credentials may still be fine. */
  | { type: 'CONNECTION_FAILED' }
  /** A recheck logged in on both servers. */
  | { type: 'CHECK_OK' }
  | { type: 'THROTTLED'; now: Date }
  | { type: 'BOUNCES'; sent: number; hardBounces: number }
  | { type: 'THROTTLE_EXPIRED'; now: Date }
  /** New credentials tested OK. */
  | { type: 'RECONNECTED' }
  | { type: 'PAUSE' }
  | { type: 'RESUME' }
  | { type: 'OWNER_REMOVED' };

export interface MailboxTransition {
  status: InboxStatusValue;
  statusReason: MailboxStatusReason | null;
  pausedUntil: Date | null;
  /** An automatic change the mailbox owner and the workspace Owner are emailed about. */
  notify: boolean;
}

/**
 * The mailbox status machine (ADR-0053). Returns null when the event changes nothing.
 * - auth failure → DISCONNECTED ("Reconnect needed"); only new credentials clear it;
 * - connection failure on a connected mailbox → ERROR; a later good check clears it;
 * - throttling → PAUSED for 24 h, then CONNECTED again on its own;
 * - bounce rate above 5% over 7 days (≥ 20 sends) → PAUSED until a person resumes it;
 * - a manual pause is never overridden by an automatic resume.
 */
export function mailboxStatusAfter(
  state: MailboxState,
  event: MailboxEvent,
): MailboxTransition | null {
  const to = (
    status: InboxStatusValue,
    statusReason: MailboxStatusReason | null,
    notify: boolean,
    pausedUntil: Date | null = null,
  ): MailboxTransition | null =>
    status === state.status &&
    statusReason === state.statusReason &&
    (pausedUntil?.getTime() ?? null) === (state.pausedUntil?.getTime() ?? null)
      ? null
      : { status, statusReason, pausedUntil, notify };

  switch (event.type) {
    case 'AUTH_FAILED':
      return state.status === 'DISCONNECTED' ? null : to('DISCONNECTED', 'AUTH_FAILED', true);
    case 'CONNECTION_FAILED':
      return state.status === 'CONNECTED' ? to('ERROR', 'CONNECTION_FAILED', true) : null;
    case 'CHECK_OK':
      return state.status === 'ERROR' ? to('CONNECTED', null, false) : null;
    case 'THROTTLED':
      if (state.status === 'DISCONNECTED') return null;
      if (state.status === 'PAUSED' && state.statusReason !== 'THROTTLED') return null;
      return to(
        'PAUSED',
        'THROTTLED',
        state.status !== 'PAUSED',
        new Date(event.now.getTime() + THROTTLE_PAUSE_MS),
      );
    case 'BOUNCES': {
      const rate = bounceRate(event.sent, event.hardBounces);
      if (rate === null || rate <= BOUNCE_PAUSE.maxRate) return null;
      return state.status === 'CONNECTED' ? to('PAUSED', 'BOUNCE_RATE', true) : null;
    }
    case 'THROTTLE_EXPIRED':
      return state.status === 'PAUSED' &&
        state.statusReason === 'THROTTLED' &&
        (state.pausedUntil === null || state.pausedUntil <= event.now)
        ? to('CONNECTED', null, false)
        : null;
    case 'RECONNECTED':
      return state.status === 'DISCONNECTED' || state.status === 'ERROR'
        ? to('CONNECTED', null, false)
        : null;
    case 'PAUSE':
      return state.status === 'DISCONNECTED' ? null : to('PAUSED', 'MANUAL', false);
    case 'RESUME':
      return state.status === 'PAUSED' ? to('CONNECTED', null, false) : null;
    case 'OWNER_REMOVED':
      return state.status === 'DISCONNECTED' ? null : to('PAUSED', 'OWNER_REMOVED', false);
  }
}
