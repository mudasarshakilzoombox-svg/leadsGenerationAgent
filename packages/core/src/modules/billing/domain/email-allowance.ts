// The email allowance (PRD §8.1-§8.3, 10-billing §3, ADR-0060): pure checks, no I/O.
// Paid plans: emails per calendar month (UTC). Trial: 100 in total and 25 per UTC day.
// null = unlimited. Replies from the inbox never count (§8.3).

export interface EmailAllowanceLimits {
  perMonth: number | null;
  total: number | null;
  perDay: number | null;
}

/** Reserved and settled sends: this month, ever, and today (UTC). */
export interface EmailAllowanceUsage {
  month: number;
  total: number;
  today: number;
}

/**
 * `TOTAL` and `MONTH` pause the campaign until the period rolls over or the plan changes;
 * `DAY` waits for the next UTC day (SendPolicy SP-11, SP-12).
 */
export type EmailAllowanceCheck = { ok: true } | { ok: false; limit: 'TOTAL' | 'MONTH' | 'DAY' };

export function checkEmailAllowance(
  limits: EmailAllowanceLimits,
  usage: EmailAllowanceUsage,
  quantity = 1,
): EmailAllowanceCheck {
  if (limits.total !== null && usage.total + quantity > limits.total) {
    return { ok: false, limit: 'TOTAL' };
  }
  if (limits.perMonth !== null && usage.month + quantity > limits.perMonth) {
    return { ok: false, limit: 'MONTH' };
  }
  if (limits.perDay !== null && usage.today + quantity > limits.perDay) {
    return { ok: false, limit: 'DAY' };
  }
  return { ok: true };
}

/** `YYYY-MM` of a UTC instant: the usage period. */
export function usagePeriod(now: Date): string {
  return now.toISOString().slice(0, 7);
}

/** Midnight UTC of the instant's day. */
export function startOfUtcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}
