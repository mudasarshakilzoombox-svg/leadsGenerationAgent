import type { BillingIntervalKey } from '@lga/contracts';

const HOUR = 3_600_000;
/**
 * Stripe finalises a renewal invoice about an hour after the period ends. Plan credits outlive
 * their period by this long so work does not stop in between; the next month's grant ends them
 * at once (ADR-0069).
 */
export const RENEWAL_OVERLAP_MS = 6 * HOUR;

/** `anchor` plus whole months in UTC; the 31st becomes the last day of a shorter month. */
export function addMonths(anchor: Date, months: number): Date {
  const y = anchor.getUTCFullYear();
  const m = anchor.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const out = new Date(anchor);
  out.setUTCFullYear(y, m, Math.min(anchor.getUTCDate(), lastDay));
  return out;
}

export interface CreditWindow {
  /** 0 is the month the paid period starts with. */
  index: number;
  start: Date;
  end: Date;
}

/**
 * The credit month `at` falls in. Monthly plans: the paid period itself. Yearly plans: months
 * counted from the start of the paid year, never past its end. Null outside the paid period.
 */
export function creditWindow(
  period: { start: Date; end: Date; interval: BillingIntervalKey },
  at: Date,
): CreditWindow | null {
  if (at < period.start || at >= period.end) return null;
  if (period.interval === 'MONTHLY') return { index: 0, start: period.start, end: period.end };
  let index = 0;
  while (addMonths(period.start, index + 1) <= at) index += 1;
  const end = addMonths(period.start, index + 1);
  return {
    index,
    start: addMonths(period.start, index),
    end: end > period.end ? period.end : end,
  };
}

/** The unique reference of a month's plan credits: its invoice, plus the month of a yearly plan. */
export function windowRef(invoiceRef: string, index: number): string {
  return index === 0 ? invoiceRef : `${invoiceRef}_m${index}`;
}

/** Credits added by an upgrade: the difference for the rest of the credit month, rounded up. */
export function proratedCredits(
  from: number,
  to: number,
  window: Pick<CreditWindow, 'start' | 'end'>,
  at: Date,
): number {
  if (to <= from) return 0;
  const total = window.end.getTime() - window.start.getTime();
  const left = Math.min(total, Math.max(0, window.end.getTime() - at.getTime()));
  return total <= 0 ? 0 : Math.ceil(((to - from) * left) / total);
}
