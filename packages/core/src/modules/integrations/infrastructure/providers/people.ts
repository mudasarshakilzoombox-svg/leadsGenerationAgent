import { EMPLOYEE_RANGES, type EmployeeRange, type Seniority } from '@lga/contracts';

// Shared by the data-provider adapters (ADR-0047, ADR-0056): seniority from a job title, head
// counts as our ranges, and profile URLs.

// First match wins, so leadership words come before the staff words that can share a title
// ("Chief Operating Officer", "Executive Director", "Executive Assistant"), and VP before C-level
// so that "Vice President" is not read as "President".
const TITLE_RULES: ReadonlyArray<[RegExp, Seniority]> = [
  [/\b(co-?founder|founder|owner|proprietor)\b/i, 'OWNER'],
  [/\b(evp|svp|vp|vice[\s-]president)\b/i, 'VP'],
  [
    /\b(chief|ceo|cto|cfo|coo|cmo|cio|cro|ciso|cpo|cco|president|managing director|chair(man|woman|person)?)\b/i,
    'C_LEVEL',
  ],
  [/\bpartner\b/i, 'PARTNER'],
  [/\b(director|head of)\b/i, 'DIRECTOR'],
  [/\b(manager|team lead|lead)\b/i, 'MANAGER'],
  [/\b(intern|junior|assistant|associate|trainee|coordinator)\b/i, 'ENTRY'],
  // Staff roles. "Officer" and "Executive" without a leadership word are not executives: in much
  // of Africa, South Asia and the UK they are staff grades ("Logistics Officer", "Sales Executive").
  [
    /\b(officer|executive|specialist|analyst|consultant|accountant|administrator|engineer|developer|designer|representative)\b/i,
    'SENIOR',
  ],
];

/** Our seniority when the job title makes it clear, else null (the provider's level decides). */
export function seniorityFromTitle(title: string | null): Seniority | null {
  if (!title) return null;
  for (const [pattern, seniority] of TITLE_RULES) {
    if (pattern.test(title)) return seniority;
  }
  return null;
}

const RANGE_FLOORS: ReadonlyArray<readonly [number, EmployeeRange]> = EMPLOYEE_RANGES.map(
  (r) => [Number.parseInt(r, 10), r] as const,
);

/** A head count (number, or a bucket such as `51-200`) → our employee range. */
export function employeeRangeOf(value: number | string | null | undefined): {
  range: EmployeeRange | null;
  count: number | null;
} {
  if (value === null || value === undefined) return { range: null, count: null };
  if (typeof value === 'string') {
    const exact = (EMPLOYEE_RANGES as readonly string[]).find((r) => r === value.trim());
    if (exact) return { range: exact as EmployeeRange, count: null };
    // A bare number as text; other bucket styles (e.g. "1K-5K") are not guessed.
    return /^\d+$/.test(value.trim())
      ? employeeRangeOf(Number(value.trim()))
      : { range: null, count: null };
  }
  if (!Number.isFinite(value) || value < 1) return { range: null, count: null };
  let range: EmployeeRange | null = null;
  for (const [floor, r] of RANGE_FLOORS) if (value >= floor) range = r;
  return { range, count: Math.round(value) };
}

/** Providers return LinkedIn handles or full URLs; we keep only full https URLs on linkedin.com. */
export function linkedinUrl(value: string | null): string | null {
  if (!value) return null;
  const url = /^https?:\/\//i.test(value) ? value : `https://www.linkedin.com/in/${value}`;
  try {
    const parsed = new URL(url);
    return parsed.hostname.endsWith('linkedin.com')
      ? `https://${parsed.hostname}${parsed.pathname}`
      : null;
  } catch {
    return null;
  }
}
