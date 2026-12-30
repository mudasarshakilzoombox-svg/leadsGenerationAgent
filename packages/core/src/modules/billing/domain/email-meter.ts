import type { UsageMeter } from '@lga/contracts';
import {
  type EmailAllowanceLimits,
  type EmailAllowanceUsage,
  usagePeriod,
} from './email-allowance.js';

export interface EmailMeter extends UsageMeter {
  /** `YYYY-MM`, or `total` when the limit covers every send (the trial). */
  period: string;
}

/**
 * The email limit a workspace sees and is warned about (PRD §8.3, ADR-0070): the monthly one, or
 * the lifetime total of a trial. With both set by hand, the one that is closer to full.
 */
export function emailMeter(
  limits: Pick<EmailAllowanceLimits, 'perMonth' | 'total'>,
  usage: Pick<EmailAllowanceUsage, 'month' | 'total'>,
  now: Date,
): EmailMeter {
  const month = { used: usage.month, limit: limits.perMonth, period: usagePeriod(now) };
  const total = { used: usage.total, limit: limits.total, period: 'total' };
  if (total.limit === null) return month;
  if (month.limit === null) return total;
  return total.used * month.limit > month.used * total.limit ? total : month;
}
