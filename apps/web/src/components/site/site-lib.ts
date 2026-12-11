// Pure helpers for the public site: prices from the plan catalog and the contact mailto link.
import {
  CREDIT_PACKS,
  MILLICREDITS_PER_CREDIT,
  PLAN_KEYS,
  PLANS,
  type PlanKey,
} from '@lga/contracts';

export type Billing = 'monthly' | 'annual';

/** `4900` → `$49`, `1500` → `$15`, `150` → `$1.50`. */
export function formatUsd(cents: number): string {
  const whole = cents % 100 === 0;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

/** Price per month in cents for a plan, or null for the free trial. */
export function monthlyPrice(key: PlanKey, billing: Billing): number | null {
  const prices = PLANS[key].prices;
  if (!prices) return null;
  return billing === 'annual' ? prices.annualPerMonth : prices.monthly;
}

/** The smallest annual saving across paid plans, in whole percent (rounded down, never overstated). */
export function annualSavingPercent(): number {
  const savings = PLAN_KEYS.flatMap((key) => {
    const prices = PLANS[key].prices;
    return prices ? [1 - prices.annualPerMonth / prices.monthly] : [];
  });
  return Math.floor(Math.min(...savings) * 100);
}

/** Credit cost for display: `1000` millicredits → `1`, `200` → `0.2`. */
export function credits(milli: number): string {
  return String(milli / MILLICREDITS_PER_CREDIT);
}

/** Credit packs with their price per credit in dollars (`$0.015`). */
export function creditPacks() {
  return Object.entries(CREDIT_PACKS).map(([key, pack]) => ({
    key,
    credits: pack.credits,
    price: pack.price,
    perCredit: `$${(pack.price / 100 / pack.credits).toFixed(3)}`,
  }));
}

export const formatCount = (n: number) => new Intl.NumberFormat('en-US').format(n);

/**
 * A `mailto:` link with subject and body. Header values are percent-encoded (RFC 6068), so a
 * visitor's text can never add recipients or headers.
 */
export function buildMailto(input: {
  to: string;
  subject: string;
  name: string;
  email: string;
  company?: string | undefined;
  message: string;
}): string {
  const lines = [
    input.message.trim(),
    '',
    '--',
    input.name.trim(),
    input.email.trim(),
    ...(input.company?.trim() ? [input.company.trim()] : []),
  ];
  const query = [
    `subject=${encodeURIComponent(input.subject.replace(/[\r\n]+/g, ' ').trim())}`,
    `body=${encodeURIComponent(lines.join('\r\n'))}`,
  ].join('&');
  return `mailto:${encodeURIComponent(input.to).replace('%40', '@')}?${query}`;
}
