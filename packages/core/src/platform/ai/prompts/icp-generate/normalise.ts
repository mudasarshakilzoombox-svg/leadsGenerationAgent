import {
  COUNTRY_CODES,
  DEPARTMENTS,
  EMPLOYEE_RANGES,
  INDUSTRIES,
  SENIORITIES,
} from '@lga/contracts';
import { overlap, tokenSet } from '../../checks/grounding.js';

/**
 * AIC-OUT-16 for `icp.generate` (ADR-0042): free-text filter values from the model are mapped
 * onto the provider-agnostic taxonomy; anything that does not map is dropped (and counted, so
 * the pipeline can WARN). Countries are not filtered by policy (owner decision 2026-11-30).
 */

const lower = (s: string) => s.normalize('NFKC').trim().toLowerCase();

const INDUSTRY_ALIASES: Record<string, (typeof INDUSTRIES)[number]> = {
  saas: 'Software',
  'b2b software': 'Software',
  'software development': 'Software',
  technology: 'Information technology services',
  'it services': 'Information technology services',
  'health care': 'Healthcare',
  'health tech': 'Healthcare',
  'health technology': 'Healthcare',
  medical: 'Healthcare',
  'medical practices': 'Healthcare',
  clinics: 'Healthcare',
  grocery: 'Retail',
  'fashion retail': 'Fashion and apparel',
  apparel: 'Fashion and apparel',
  cosmetics: 'Consumer goods',
  'home goods': 'Retail',
  'pharmacy chains': 'Retail',
  'food and drink': 'Food and beverages',
  'subscription boxes': 'E-commerce',
  marketplaces: 'E-commerce',
  logistics: 'Logistics and supply chain',
  warehousing: 'Logistics and supply chain',
  'transport and haulage': 'Transportation',
  delivery: 'Transportation',
  legal: 'Legal services',
  'law firms': 'Legal services',
  property: 'Real estate',
  universities: 'Education',
  'primary schools': 'Education',
  'school districts': 'Education',
  'academy trusts': 'Education',
  'non-profits': 'Non-profit',
  nonprofit: 'Non-profit',
  'financial services': 'Financial services',
  payments: 'Fintech',
  'cold storage': 'Logistics and supply chain',
  oncology: 'Biotechnology',
  'rare diseases': 'Biotechnology',
  vaccines: 'Pharmaceuticals',
  dermatology: 'Healthcare',
  'field services': 'Facilities services',
  'corporate offices': 'Facilities services',
  'retail parks': 'Real estate',
  utilities: 'Energy and utilities',
  energy: 'Energy and utilities',
  'automotive parts': 'Automotive',
  'consumer electronics': 'Consumer electronics',
  furniture: 'Consumer goods',
  'professional services': 'Professional services',
  restaurants: 'Restaurants',
  hospitality: 'Hospitality',
  travel: 'Travel and tourism',
  media: 'Entertainment and media',
  'developer tools': 'Software',
  cybersecurity: 'Cybersecurity',
};

export function normaliseIndustry(value: string): (typeof INDUSTRIES)[number] | null {
  const v = lower(value);
  if (!v) return null;
  const exact = INDUSTRIES.find((i) => i.toLowerCase() === v);
  if (exact) return exact;
  const alias = INDUSTRY_ALIASES[v] ?? INDUSTRY_ALIASES[v.replace(/s$/, '')];
  if (alias) return alias;
  let best: { industry: (typeof INDUSTRIES)[number]; score: number } | null = null;
  const tokens = tokenSet(v);
  for (const industry of INDUSTRIES) {
    const score = Math.max(overlap(industry, tokens), overlap(v, tokenSet(industry)));
    if (score >= 0.5 && (!best || score > best.score)) best = { industry, score };
  }
  return best?.industry ?? null;
}

const RANGE_BOUNDS: Array<[(typeof EMPLOYEE_RANGES)[number], number, number]> = [
  ['1-10', 1, 10],
  ['11-50', 11, 50],
  ['51-200', 51, 200],
  ['201-500', 201, 500],
  ['501-1000', 501, 1000],
  ['1001-5000', 1001, 5000],
  ['5001-10000', 5001, 10000],
  ['10001+', 10001, Number.MAX_SAFE_INTEGER],
];

/** "51-200", "50 to 200 employees", "500+", "1,000-5,000" → the overlapping buckets. */
export function normaliseEmployeeRange(value: string): Array<(typeof EMPLOYEE_RANGES)[number]> {
  const v = lower(value).replace(/,/g, '');
  const exact = EMPLOYEE_RANGES.find((r) => r === v);
  if (exact) return [exact];
  const numbers = (v.match(/\d+(?:\.\d+)?k?/g) ?? []).map((n) =>
    n.endsWith('k') ? Number(n.slice(0, -1)) * 1000 : Number(n),
  );
  if (!numbers.length) return [];
  const low = numbers[0]!;
  const high =
    v.includes('+') || numbers.length === 1 ? (v.includes('+') ? Infinity : low) : numbers[1]!;
  return RANGE_BOUNDS.filter(([, a, b]) => a <= high && b >= low).map(([r]) => r);
}

const COUNTRY_ALIASES: Record<string, (typeof COUNTRY_CODES)[number]> = {
  uk: 'GB',
  'united kingdom': 'GB',
  'great britain': 'GB',
  england: 'GB',
  scotland: 'GB',
  wales: 'GB',
  usa: 'US',
  'united states': 'US',
  'united states of america': 'US',
  america: 'US',
  canada: 'CA',
  australia: 'AU',
  ireland: 'IE',
  germany: 'DE',
  france: 'FR',
  spain: 'ES',
  italy: 'IT',
  netherlands: 'NL',
  'the netherlands': 'NL',
  belgium: 'BE',
  austria: 'AT',
  switzerland: 'CH',
  sweden: 'SE',
  norway: 'NO',
  denmark: 'DK',
  finland: 'FI',
  poland: 'PL',
  portugal: 'PT',
  'new zealand': 'NZ',
  india: 'IN',
  singapore: 'SG',
  japan: 'JP',
  brazil: 'BR',
  mexico: 'MX',
  'south africa': 'ZA',
  'united arab emirates': 'AE',
  uae: 'AE',
};

export function normaliseCountry(value: string): (typeof COUNTRY_CODES)[number] | null {
  const v = lower(value);
  const code = v.toUpperCase();
  if ((COUNTRY_CODES as readonly string[]).includes(code))
    return code as (typeof COUNTRY_CODES)[number];
  return COUNTRY_ALIASES[v] ?? null;
}

const SENIORITY_ALIASES: Record<string, (typeof SENIORITIES)[number]> = {
  'c-level': 'C_LEVEL',
  'c level': 'C_LEVEL',
  'c-suite': 'C_LEVEL',
  cxo: 'C_LEVEL',
  executive: 'C_LEVEL',
  'vice president': 'VP',
  head: 'DIRECTOR',
  'head of': 'DIRECTOR',
  lead: 'MANAGER',
  founder: 'OWNER',
  'co-founder': 'OWNER',
  principal: 'PARTNER',
  junior: 'ENTRY',
};

export function normaliseSeniority(value: string): (typeof SENIORITIES)[number] | null {
  const v = lower(value);
  const upper = v.toUpperCase().replace(/[\s-]+/g, '_');
  if ((SENIORITIES as readonly string[]).includes(upper))
    return upper as (typeof SENIORITIES)[number];
  return SENIORITY_ALIASES[v] ?? null;
}

export function normaliseDepartment(value: string): (typeof DEPARTMENTS)[number] | null {
  const v = lower(value);
  const exact = DEPARTMENTS.find((d) => d.toLowerCase() === v);
  if (exact) return exact;
  if (/\b(it|information technology)\b/.test(v)) return 'Information technology';
  if (/\bhr\b|people/.test(v)) return 'Human resources';
  if (/\bops\b/.test(v)) return 'Operations';
  if (/support|service/.test(v)) return 'Customer success';
  let best: { dept: (typeof DEPARTMENTS)[number]; score: number } | null = null;
  for (const dept of DEPARTMENTS) {
    const score = overlap(dept, tokenSet(v));
    if (score >= 0.5 && (!best || score > best.score)) best = { dept, score };
  }
  return best?.dept ?? null;
}

/** Normalise a list with `fn`, de-duplicated, counting dropped values. */
export function normaliseList<T>(
  values: readonly string[],
  fn: (value: string) => T | T[] | null,
  counter: { dropped: number },
): T[] {
  const out: T[] = [];
  for (const value of values) {
    const mapped = fn(value);
    const items = mapped === null ? [] : Array.isArray(mapped) ? mapped : [mapped];
    if (!items.length) counter.dropped += 1;
    for (const item of items) if (!out.includes(item)) out.push(item);
  }
  return out;
}
