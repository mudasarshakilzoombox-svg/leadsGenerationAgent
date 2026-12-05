import { createHash } from 'node:crypto';
import {
  DEFAULT_SCORING_WEIGHTS,
  type Exclusions,
  type Firmographics,
  type ReasonOutcome,
  type ScoreBreakdown,
  type ScoreComponent,
  type ScoreReason,
  type ScoringWeights,
  type Tier,
  TIER_THRESHOLDS,
} from '@lga/contracts';
import { isExcludedDomain } from '../../prospecting/domain/index.js';

/** Bumped whenever the rules below change: every lead is then rescored once (ADR-0052). */
export const SCORING_VERSION = 'v1';

export interface ScoringCompany {
  domain: string | null;
  industry: string | null;
  subIndustry: string | null;
  employeeCount: number | null;
  employeeRange: string | null;
  revenueRange: string | null;
  hqCountry: string | null;
  technologies: readonly string[];
  keywords: readonly string[];
}

export interface ScoringContact {
  title: string | null;
  /** `UNKNOWN` when not known. */
  seniority: string;
  department: string | null;
  emailStatus: string;
  hasEmail: boolean;
  linkedinUrl: string | null;
  country: string | null;
}

export interface ScoringPersona {
  id: string;
  name: string;
  titleKeywords: readonly string[];
  seniorities: readonly string[];
  departments: readonly string[];
}

export interface ScoringIcp {
  id: string;
  version: number;
  firmographics: Firmographics;
  exclusions: Exclusions;
  /** In priority order: on a tie the first persona wins. */
  personas: readonly ScoringPersona[];
  weights: ScoringWeights;
}

export interface LeadScoreResult {
  score: number;
  tier: Tier;
  /** The best-matching persona, or null when none matches. */
  segmentId: string | null;
  breakdown: ScoreBreakdown;
}

/** PRD SCO-01: A ≥ 80, B 60–79, C 40–59, D < 40. */
export function tierFor(score: number): Tier {
  if (score >= TIER_THRESHOLDS.A) return 'A';
  if (score >= TIER_THRESHOLDS.B) return 'B';
  if (score >= TIER_THRESHOLDS.C) return 'C';
  return 'D';
}

/** The tier shown and filtered on: a person's override wins over the computed one (SCO-03). */
export function effectiveTier(computed: Tier | null, override: Tier | null): Tier | null {
  return override ?? computed;
}

/** True when this tier change should trigger homepage research (ENR-04 AC1, ADR-0050 §3). */
export function enteredTopTier(before: Tier | null, after: Tier | null): boolean {
  const top = (t: Tier | null) => t === 'A' || t === 'B';
  return top(after) && !top(before);
}

// ------------------------------------------------------------------------------ helpers

const norm = (v: string | null | undefined) => (v ?? '').normalize('NFKC').trim().toLowerCase();
const escapeRe = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whole-word, case-insensitive keyword match ("ops" matches "Head of Ops", not "Shops"). */
export function titleMatches(title: string, keyword: string): boolean {
  const k = norm(keyword);
  if (!k) return false;
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(k)}($|[^\\p{L}\\p{N}])`, 'iu').test(norm(title));
}

/** "SaaS" vs "Software": equal, or one contains the other (at least 4 characters). */
function industryMatches(companyValue: string, icpValue: string): boolean {
  const a = norm(companyValue);
  const b = norm(icpValue);
  if (!a || !b) return false;
  if (a === b) return true;
  return (a.length >= 4 && b.includes(a)) || (b.length >= 4 && a.includes(b));
}

/** '11-50' → [11, 50]; '10001+' → [10001, ∞]. Null for anything else. */
export function rangeBounds(range: string): [number, number] | null {
  const plus = /^(\d+)\+$/.exec(range);
  if (plus) return [Number(plus[1]), Number.POSITIVE_INFINITY];
  const span = /^(\d+)-(\d+)$/.exec(range);
  return span ? [Number(span[1]), Number(span[2])] : null;
}

const pretty = (range: string) => range.replace('-', '–');

const reason = (
  component: ScoreComponent,
  code: string,
  outcome: ReasonOutcome,
  text: string,
): ScoreReason => ({ component, code, outcome, text });

const CREDIT: Record<ReasonOutcome, number> = { MATCH: 1, PARTIAL: 0.5, UNKNOWN: 0.5, MISS: 0 };

// ------------------------------------------------------------------------------ fit

/** Relative weight of each firmographic criterion the ICP sets (renormalized over those set). */
const FIT_WEIGHTS = { industry: 35, size: 25, country: 20, revenue: 10, technology: 10 } as const;

interface Part {
  points: number;
  reasons: ScoreReason[];
}

function fitPart(company: ScoringCompany | null, contact: ScoringContact, icp: ScoringIcp): Part {
  const f = icp.firmographics;
  const x = icp.exclusions;
  const country = company?.hqCountry ?? contact.country;

  // An exclusion overrides everything (companies are normally skipped at admission).
  const excludedIndustry =
    company?.industry && x.industries.find((i) => industryMatches(company.industry!, i));
  if (excludedIndustry) {
    return {
      points: 0,
      reasons: [
        reason('fit', 'industry_excluded', 'MISS', `Industry excluded: ${excludedIndustry}`),
      ],
    };
  }
  if (country && x.countries.includes(country as never)) {
    return {
      points: 0,
      reasons: [reason('fit', 'country_excluded', 'MISS', `Country excluded: ${country}`)],
    };
  }
  if (company?.domain && isExcludedDomain(company.domain, x.domains)) {
    return {
      points: 0,
      reasons: [reason('fit', 'domain_excluded', 'MISS', `Domain excluded: ${company.domain}`)],
    };
  }

  const scored: Array<{ weight: number; outcome: ReasonOutcome; reason: ScoreReason }> = [];
  const add = (weight: number, code: string, outcome: ReasonOutcome, text: string) =>
    scored.push({ weight, outcome, reason: reason('fit', code, outcome, text) });

  if (f.industries.length) {
    const values = [company?.industry, company?.subIndustry].filter((v): v is string => !!v);
    const hit = f.industries.find((i) => values.some((v) => industryMatches(v, i)));
    if (hit) add(FIT_WEIGHTS.industry, 'industry', 'MATCH', `Industry matches: ${hit}`);
    else if (!values.length) add(FIT_WEIGHTS.industry, 'industry', 'UNKNOWN', 'Industry unknown');
    else add(FIT_WEIGHTS.industry, 'industry', 'MISS', `Industry ${values[0]} is not in the ICP`);
  }

  if (f.employeeRanges.length) {
    const wanted = f.employeeRanges.map(pretty).join(', ');
    const count = company?.employeeCount ?? null;
    if (count !== null) {
      const hit = f.employeeRanges.find((r) => {
        const b = rangeBounds(r);
        return b !== null && count >= b[0] && count <= b[1];
      });
      if (hit)
        add(FIT_WEIGHTS.size, 'size', 'MATCH', `Company size ${count} within ${pretty(hit)}`);
      else add(FIT_WEIGHTS.size, 'size', 'MISS', `Company size ${count} outside ${wanted}`);
    } else if (company?.employeeRange) {
      const hit = f.employeeRanges.includes(company.employeeRange as never);
      add(
        FIT_WEIGHTS.size,
        'size',
        hit ? 'MATCH' : 'MISS',
        hit
          ? `Company size ${pretty(company.employeeRange)} matches`
          : `Company size ${pretty(company.employeeRange)} outside ${wanted}`,
      );
    } else add(FIT_WEIGHTS.size, 'size', 'UNKNOWN', 'Company size unknown');
  }

  if (f.countries.length) {
    if (!country) add(FIT_WEIGHTS.country, 'country', 'UNKNOWN', 'Country unknown');
    else if (f.countries.includes(country as never))
      add(FIT_WEIGHTS.country, 'country', 'MATCH', `Country matches: ${country}`);
    else add(FIT_WEIGHTS.country, 'country', 'MISS', `Country ${country} is not targeted`);
  }

  if (f.revenueRanges.length) {
    const revenue = company?.revenueRange ?? null;
    if (!revenue) add(FIT_WEIGHTS.revenue, 'revenue', 'UNKNOWN', 'Revenue unknown');
    else if (f.revenueRanges.includes(revenue as never))
      add(FIT_WEIGHTS.revenue, 'revenue', 'MATCH', `Revenue ${revenue} matches`);
    else add(FIT_WEIGHTS.revenue, 'revenue', 'MISS', `Revenue ${revenue} is outside the ICP`);
  }

  const wantedTech = [...f.technologies, ...f.keywords].filter((t) => norm(t));
  if (wantedTech.length) {
    const have = [...(company?.technologies ?? []), ...(company?.keywords ?? [])].map(norm);
    const hit = wantedTech.find((t) => have.includes(norm(t)));
    if (hit) add(FIT_WEIGHTS.technology, 'technology', 'MATCH', `Uses or mentions ${hit}`);
    else if (!have.length)
      add(FIT_WEIGHTS.technology, 'technology', 'UNKNOWN', 'Technologies unknown');
    else
      add(FIT_WEIGHTS.technology, 'technology', 'MISS', 'No targeted technology or keyword found');
  }

  if (!scored.length) {
    return {
      points: 50,
      reasons: [reason('fit', 'no_criteria', 'UNKNOWN', 'ICP sets no company criteria')],
    };
  }
  const total = scored.reduce((s, c) => s + c.weight, 0);
  const got = scored.reduce((s, c) => s + c.weight * CREDIT[c.outcome], 0);
  return { points: (100 * got) / total, reasons: scored.map((c) => c.reason) };
}

// ------------------------------------------------------------------------------ persona

const PERSONA_POINTS = { title: 60, seniority: 25, department: 15 } as const;

const SENIORITY_TEXT: Record<string, string> = {
  C_LEVEL: 'C-level',
  VP: 'VP',
  DIRECTOR: 'Director',
  MANAGER: 'Manager',
  SENIOR: 'Senior',
  ENTRY: 'Entry level',
  OWNER: 'Owner',
  PARTNER: 'Partner',
};

function personaCandidate(contact: ScoringContact, p: ScoringPersona): Part & { matched: boolean } {
  const reasons: ScoreReason[] = [];
  let points = 0;
  let matched = false;

  const keyword = contact.title
    ? p.titleKeywords.find((k) => titleMatches(contact.title!, k))
    : null;
  if (!contact.title) {
    reasons.push(reason('persona', 'title', 'UNKNOWN', 'No job title to match a persona'));
  } else if (keyword) {
    points += PERSONA_POINTS.title;
    matched = true;
    reasons.push(
      reason('persona', 'title', 'MATCH', `Title '${contact.title}' matches persona '${p.name}'`),
    );
  } else {
    reasons.push(
      reason(
        'persona',
        'title',
        'MISS',
        `Title '${contact.title}' does not match persona '${p.name}'`,
      ),
    );
  }

  const seniority = contact.seniority === 'UNKNOWN' ? null : contact.seniority;
  if (!p.seniorities.length) {
    points += PERSONA_POINTS.seniority;
  } else if (!seniority) {
    points += PERSONA_POINTS.seniority * CREDIT.UNKNOWN;
    reasons.push(reason('persona', 'seniority', 'UNKNOWN', 'Seniority unknown'));
  } else if (p.seniorities.includes(seniority)) {
    points += PERSONA_POINTS.seniority;
    matched = true;
    reasons.push(
      reason(
        'persona',
        'seniority',
        'MATCH',
        `Seniority ${SENIORITY_TEXT[seniority] ?? seniority} matches`,
      ),
    );
  } else {
    reasons.push(
      reason(
        'persona',
        'seniority',
        'MISS',
        `Seniority ${SENIORITY_TEXT[seniority] ?? seniority} is not targeted`,
      ),
    );
  }

  if (!p.departments.length) {
    points += PERSONA_POINTS.department;
  } else if (!contact.department) {
    points += PERSONA_POINTS.department * CREDIT.UNKNOWN;
    reasons.push(reason('persona', 'department', 'UNKNOWN', 'Department unknown'));
  } else if (p.departments.some((d) => norm(d) === norm(contact.department))) {
    points += PERSONA_POINTS.department;
    matched = true;
    reasons.push(
      reason('persona', 'department', 'MATCH', `Department ${contact.department} matches`),
    );
  } else {
    reasons.push(
      reason('persona', 'department', 'MISS', `Department ${contact.department} is not targeted`),
    );
  }
  return { points, reasons, matched };
}

function personaPart(
  contact: ScoringContact,
  personas: readonly ScoringPersona[],
): Part & { segmentId: string | null } {
  if (!personas.length) {
    return {
      points: 50,
      segmentId: null,
      reasons: [reason('persona', 'no_personas', 'UNKNOWN', 'ICP has no personas')],
    };
  }
  let best: (Part & { matched: boolean; id: string }) | null = null;
  for (const p of personas) {
    const candidate = { ...personaCandidate(contact, p), id: p.id };
    if (!best || candidate.points > best.points) best = candidate;
  }
  return {
    points: best!.points,
    reasons: best!.reasons,
    segmentId: best!.matched ? best!.id : null,
  };
}

// ------------------------------------------------------------------------------ data quality

const EMAIL_POINTS: Record<string, { points: number; outcome: ReasonOutcome; text: string }> = {
  VALID: { points: 50, outcome: 'MATCH', text: 'Email verified' },
  CATCH_ALL: { points: 30, outcome: 'PARTIAL', text: 'Email domain accepts all addresses' },
  UNVERIFIED: { points: 20, outcome: 'UNKNOWN', text: 'Email not verified yet' },
  UNKNOWN: { points: 20, outcome: 'UNKNOWN', text: 'Email could not be verified' },
  ROLE: { points: 10, outcome: 'PARTIAL', text: 'Shared role address' },
  INVALID: { points: 0, outcome: 'MISS', text: 'Email is invalid' },
  DISPOSABLE: { points: 0, outcome: 'MISS', text: 'Disposable email address' },
  NOT_FOUND: { points: 0, outcome: 'MISS', text: 'No email address' },
};

function dataQualityPart(company: ScoringCompany | null, contact: ScoringContact): Part {
  const reasons: ScoreReason[] = [];
  let points = 0;
  const email = contact.hasEmail
    ? (EMAIL_POINTS[contact.emailStatus] ?? EMAIL_POINTS.UNKNOWN!)
    : EMAIL_POINTS.NOT_FOUND!;
  points += email.points;
  reasons.push(reason('dataQuality', 'email', email.outcome, email.text));

  const check = (has: boolean, value: number, code: string, yes: string, no: string) => {
    if (has) points += value;
    reasons.push(reason('dataQuality', code, has ? 'MATCH' : 'MISS', has ? yes : no));
  };
  check(!!contact.title, 15, 'title', 'Job title known', 'No job title');
  check(!!company?.domain, 15, 'domain', 'Company website known', 'No company website');
  check(!!contact.linkedinUrl, 10, 'linkedin', 'LinkedIn profile known', 'No LinkedIn profile');
  check(
    !!(contact.country ?? company?.hqCountry),
    10,
    'country',
    'Country known',
    'Country unknown',
  );
  return { points, reasons };
}

// ------------------------------------------------------------------------------ score

/** Stable JSON (sorted keys) so the hash does not depend on property order. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Deterministic, explainable lead score (PRD SCO-01, SCO-02; ADR-0052): firmographic fit,
 * persona fit and data quality, each 0–100, weighted per ICP (default 50/30/20). Every point has
 * a reason. Pure: the same inputs always give the same score and the same `inputHash`.
 */
export function scoreLead(
  company: ScoringCompany | null,
  contact: ScoringContact,
  icp: ScoringIcp,
): LeadScoreResult {
  const weights = icp.weights;
  const fit = fitPart(company, contact, icp);
  const persona = personaPart(contact, icp.personas);
  const quality = dataQualityPart(company, contact);
  const parts = {
    fit: Math.round(fit.points),
    persona: Math.round(persona.points),
    dataQuality: Math.round(quality.points),
  };
  const weighted =
    (fit.points * weights.fit +
      persona.points * weights.persona +
      quality.points * weights.dataQuality) /
    100;
  const score = Math.max(0, Math.min(100, Math.round(weighted)));
  const inputHash = createHash('sha256')
    .update(stable({ v: SCORING_VERSION, company, contact, icp }))
    .digest('hex');
  return {
    score,
    tier: tierFor(score),
    segmentId: persona.segmentId,
    breakdown: {
      ...parts,
      intent: null,
      engagement: null,
      aiAdjustment: null,
      weights: { ...weights },
      reasons: [...fit.reasons, ...persona.reasons, ...quality.reasons],
      inputHash,
      schemaVersion: 1,
    },
  };
}

/** The weights stored on an ICP (`{}` means the PRD defaults; a malformed value too). */
export function weightsOf(value: unknown): ScoringWeights {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const w = value as Record<string, unknown>;
    const ok = (n: unknown): n is number =>
      Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 100;
    if (
      ok(w.fit) &&
      ok(w.persona) &&
      ok(w.dataQuality) &&
      w.fit + w.persona + w.dataQuality === 100
    ) {
      return { fit: w.fit, persona: w.persona, dataQuality: w.dataQuality };
    }
  }
  return { ...DEFAULT_SCORING_WEIGHTS };
}
