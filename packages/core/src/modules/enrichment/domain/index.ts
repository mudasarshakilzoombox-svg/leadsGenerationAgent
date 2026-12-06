// Pure enrichment rules (PRD ENR-01, ENR-03, ENR-04 basic, §8.4, ADR-0050). No I/O.
import { RESEARCH_CACHE_DAYS } from '@lga/contracts';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Facts expire, and research is not charged again, after 90 days (PRD §8.4). */
export function researchExpiry(now: Date, days = RESEARCH_CACHE_DAYS): Date {
  return new Date(now.getTime() + days * DAY_MS);
}

export function researchFreshSince(now: Date, days = RESEARCH_CACHE_DAYS): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

/** `research:{companyId}:{yyyymm}` (10-billing §5.1). The 90-day cache is checked first. */
export function researchCreditKey(companyId: string, now: Date): string {
  return `research:${companyId}:${now.toISOString().slice(0, 7).replace('-', '')}`;
}

/**
 * On our own Hunter key (ADR-0055): `find:{contactId}:{yyyymmdd}` for Find email and
 * `coenrich:{companyId}:{yyyymm}` for Enrich company. A retried job replays the hold; a charged
 * one is never charged again in the same period.
 */
export function emailFinderCreditKey(contactId: string, now: Date): string {
  return `find:${contactId}:${now.toISOString().slice(0, 10).replaceAll('-', '')}`;
}

export function companyEnrichmentCreditKey(companyId: string, now: Date): string {
  return `coenrich:${companyId}:${now.toISOString().slice(0, 7).replace('-', '')}`;
}

export type EnrichmentSkip =
  'DELETED' | 'EXCLUDED' | 'SUPPRESSED' | 'PENDING' | 'HAS_EMAIL' | 'MISSING_NAME' | 'NO_DOMAIN';

export interface FindableContact {
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  status: string;
  deletedAt: Date | null;
  emailSearchRequestedAt: Date | null;
  companyDomain: string | null;
  /** The company's status; null when the contact has no company. */
  companyStatus?: string | null;
}

/** ENR-01: the finder needs a first and last name and the company domain, and no address yet. */
export function decideFindEmail(c: FindableContact): EnrichmentSkip | null {
  if (c.deletedAt) return 'DELETED';
  if (c.status !== 'ACTIVE') return 'EXCLUDED';
  if (c.companyStatus && c.companyStatus !== 'ACTIVE') return 'EXCLUDED';
  if (c.email) return 'HAS_EMAIL';
  if (c.emailSearchRequestedAt) return 'PENDING';
  if (!c.firstName?.trim() || !c.lastName?.trim()) return 'MISSING_NAME';
  if (!c.companyDomain) return 'NO_DOMAIN';
  return null;
}

export interface CompanyTarget {
  status: string;
  deletedAt: Date | null;
  requestedAt: Date | null;
}

/** Company enrichment and research: active companies with nothing pending. */
export function decideCompany(c: CompanyTarget): EnrichmentSkip | null {
  if (c.deletedAt) return 'DELETED';
  if (c.status !== 'ACTIVE') return 'EXCLUDED';
  if (c.requestedAt) return 'PENDING';
  return null;
}

/**
 * Research is fresh (no new charge, PRD §8.4) when the company has unexpired facts or was
 * researched within 90 days with nothing found; a failed fetch can be retried.
 */
export function researchIsFresh(
  c: { researchOutcome: string | null; researchedAt: Date | null; unexpiredFacts: number },
  now: Date,
): boolean {
  if (c.unexpiredFacts > 0) return true;
  return (
    c.researchOutcome === 'NONE' &&
    c.researchedAt !== null &&
    c.researchedAt > researchFreshSince(now)
  );
}

/** Firmographics the provider may fill (ENR-03): only fields that are empty today. */
export interface Firmographics {
  industry: string | null;
  employeeRange: string | null;
  employeeCount: number | null;
  hqCountry: string | null;
  hqRegion: string | null;
  hqCity: string | null;
  description: string | null;
  foundedYear: number | null;
  technologies: string[];
}

export type FilledFields = Partial<Firmographics>;

/**
 * ENR-03 AC1: the fields to write, each only when it is empty today and the provider has a
 * value. Values entered by hand or by an earlier source are never overwritten.
 */
export function fillBlanks(current: Firmographics, found: Firmographics): FilledFields {
  const out: FilledFields = {};
  const scalar = [
    'industry',
    'employeeRange',
    'employeeCount',
    'hqCountry',
    'hqRegion',
    'hqCity',
    'description',
    'foundedYear',
  ] as const;
  for (const key of scalar) {
    const value = found[key];
    if ((current[key] === null || current[key] === '') && value !== null && value !== '') {
      (out as Record<string, unknown>)[key] = value;
    }
  }
  if (current.technologies.length === 0 && found.technologies.length > 0) {
    out.technologies = found.technologies;
  }
  return out;
}

/** Provenance values per filled field (strings, for the value hash). */
export function provenanceValues(filled: FilledFields): Record<string, string> {
  return Object.fromEntries(
    Object.entries(filled).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : String(v)]),
  );
}
