import type { Department, Seniority } from '@lga/contracts';
import { domainMatches, normalizeDomain } from '../../compliance/domain/index.js';

// Admission rules for discovered companies and people (PRD DISC-03 AC2/AC3, ADR-0047). Pure.

/** Webmail and consumer mail domains: never a company, never searched (business contacts only). */
const WEBMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'ymail.com',
  'aol.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'gmx.de',
  'gmx.net',
  'web.de',
  'mail.com',
  'mail.ru',
  'yandex.ru',
  'yandex.com',
  'qq.com',
  '163.com',
  '126.com',
  'zoho.com',
  'fastmail.com',
]);

export function isWebmailDomain(domain: string): boolean {
  const d = normalizeDomain(domain);
  if (WEBMAIL_DOMAINS.has(d)) return true;
  // Country variants such as yahoo.co.uk, hotmail.fr, outlook.de.
  return /^(yahoo|hotmail|outlook|live|gmx|yandex)\.[a-z.]{2,6}$/.test(d);
}

/** True when the ICP excludes this domain (or a parent of it). */
export function isExcludedDomain(domain: string, excludeDomains: readonly string[]): boolean {
  return excludeDomains.some((x) => domainMatches(domain, x));
}

export type SkipReason = 'excluded' | 'webmail' | 'company_excluded';

/** Why a company is skipped before any paid call, or null to search it. */
export function companySkipReason(
  domain: string,
  excludeDomains: readonly string[],
  companyStatus: 'ACTIVE' | 'EXCLUDED' | 'DO_NOT_CONTACT' | null,
): SkipReason | null {
  if (isWebmailDomain(domain)) return 'webmail';
  if (isExcludedDomain(domain, excludeDomains)) return 'excluded';
  if (companyStatus === 'EXCLUDED' || companyStatus === 'DO_NOT_CONTACT') return 'company_excluded';
  return null;
}

export interface PersonaRef {
  id: string;
  titleKeywords: readonly string[];
  seniorities: readonly Seniority[];
  departments: readonly Department[];
}

/**
 * The persona a discovered person fits best (the lead's segment): a title keyword counts 2, a
 * matching seniority or department 1 each. Null when nothing matches.
 */
export function matchPersona(
  person: { title: string | null; seniority: Seniority | null; department: Department | null },
  personas: readonly PersonaRef[],
): string | null {
  const title = (person.title ?? '').toLowerCase();
  let best: { id: string; score: number } | null = null;
  for (const p of personas) {
    let score = 0;
    if (title && p.titleKeywords.some((k) => k && title.includes(k.toLowerCase()))) score += 2;
    if (person.seniority && p.seniorities.includes(person.seniority)) score += 1;
    if (person.department && p.departments.includes(person.department)) score += 1;
    if (score > 0 && (!best || score > best.score)) best = { id: p.id, score };
  }
  return best?.id ?? null;
}

/** Dedupe key for name + company matching (DISC-03 AC2), or null without a full name. */
export function nameKey(firstName: string | null, lastName: string | null): string | null {
  const f = firstName?.normalize('NFKC').trim().toLowerCase();
  const l = lastName?.normalize('NFKC').trim().toLowerCase();
  return f && l ? `${f} ${l}` : null;
}

export function fullName(firstName: string | null, lastName: string | null): string | null {
  const name = [firstName?.trim(), lastName?.trim()].filter(Boolean).join(' ');
  return name || null;
}
