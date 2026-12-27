import {
  type ColumnMapping,
  COUNTRY_CODES,
  type ImportField,
  type ImportRowReason,
} from '@lga/contracts';
import { normalizeDomain } from '../../compliance/domain/index.js';
import { isWebmailDomain } from './admission.js';

// CSV import rules (PRD DISC-04, TM-08, ADR-0048). Pure: no I/O.

// ------------------------------------------------------------------ sniffing

export type CsvEncoding = 'utf-8' | 'windows-1252';

export type SniffResult =
  { ok: true; encoding: CsvEncoding; bom: boolean } | { ok: false; reason: 'binary' | 'empty' };

/** Magic numbers of common binary formats a renamed file might carry (polyglots, TM-08). */
const BINARY_SIGNATURES: readonly number[][] = [
  [0x25, 0x50, 0x44, 0x46], // %PDF
  [0x50, 0x4b, 0x03, 0x04], // zip / xlsx / docx
  [0x89, 0x50, 0x4e, 0x47], // png
  [0x47, 0x49, 0x46, 0x38], // gif
  [0xff, 0xd8, 0xff], // jpeg
  [0x7f, 0x45, 0x4c, 0x46], // elf
  [0x4d, 0x5a], // exe
  [0xd0, 0xcf, 0x11, 0xe0], // ole2 (xls)
];

/**
 * Looks at the first 4 KB: text only (no NUL bytes, no binary signature), UTF-8 (BOM allowed) or,
 * when it is not valid UTF-8, windows-1252 (common in spreadsheet exports).
 */
export function sniffCsv(sample: Uint8Array): SniffResult {
  if (sample.length === 0) return { ok: false, reason: 'empty' };
  if (sample.includes(0)) return { ok: false, reason: 'binary' };
  for (const sig of BINARY_SIGNATURES) {
    if (sig.every((b, i) => sample[i] === b)) return { ok: false, reason: 'binary' };
  }
  const bom = sample[0] === 0xef && sample[1] === 0xbb && sample[2] === 0xbf;
  // A multi-byte character may be cut at the end of the sample: ignore the last 3 bytes.
  const body = sample.length > 8 ? sample.subarray(0, sample.length - 3) : sample;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(body);
    return { ok: true, encoding: 'utf-8', bom };
  } catch {
    return { ok: true, encoding: 'windows-1252', bom: false };
  }
}

/** Display-safe file name (never used in paths): no directories, controls or odd characters. */
export function displayFileName(name: string | undefined): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  // Control characters (U+0000–U+001F, U+007F) and characters unsafe in display text.
  const clean = [...base]
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code > 0x1f && code !== 0x7f && !'<>"\'`'.includes(ch);
    })
    .join('')
    .trim()
    .slice(0, 200);
  return clean || 'import.csv';
}

export function hasCsvExtension(name: string | undefined): boolean {
  return /\.csv$/i.test(name ?? '');
}

// ------------------------------------------------------------------ mapping

const SYNONYMS: Record<ImportField, readonly string[]> = {
  email: ['email', 'emailaddress', 'workemail', 'businessemail', 'mail', 'email1', 'e-mail'],
  firstName: ['firstname', 'first', 'givenname', 'forename', 'fname'],
  lastName: ['lastname', 'last', 'surname', 'familyname', 'lname'],
  fullName: ['name', 'fullname', 'contactname', 'contact', 'person'],
  title: ['title', 'jobtitle', 'position', 'role', 'designation', 'job'],
  companyName: [
    'company',
    'companyname',
    'organization',
    'organisation',
    'account',
    'accountname',
    'employer',
  ],
  companyWebsite: [
    'website',
    'companywebsite',
    'domain',
    'companydomain',
    'url',
    'web',
    'site',
    'websiteurl',
  ],
  linkedinUrl: [
    'linkedin',
    'linkedinurl',
    'linkedinprofile',
    'personlinkedinurl',
    'linkedinprofileurl',
  ],
  country: ['country', 'countrycode', 'location', 'countryname'],
};

const squash = (header: string) => header.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Auto-detects the mapping from the header row (each field at most once, first match wins). */
export function detectMapping(columns: readonly string[]): ColumnMapping {
  const mapping: ColumnMapping = {};
  const used = new Set<ImportField>();
  for (const column of columns) {
    const key = squash(column);
    let field: ImportField | null = null;
    for (const [candidate, names] of Object.entries(SYNONYMS) as Array<
      [ImportField, readonly string[]]
    >) {
      if (!used.has(candidate) && names.includes(key)) {
        field = candidate;
        break;
      }
    }
    if (field) used.add(field);
    mapping[column] = field;
  }
  return mapping;
}

export type MappingProblem = 'UNKNOWN_COLUMN' | 'NO_EMAIL_OR_NAME';

/** A usable mapping names only real columns and maps email, or a name (full, or first + last). */
export function mappingProblem(
  mapping: ColumnMapping,
  columns: readonly string[],
): MappingProblem | null {
  const known = new Set(columns);
  if (Object.keys(mapping).some((c) => !known.has(c))) return 'UNKNOWN_COLUMN';
  const fields = new Set(Object.values(mapping).filter(Boolean));
  const hasName = fields.has('fullName') || (fields.has('firstName') && fields.has('lastName'));
  return fields.has('email') || hasName ? null : 'NO_EMAIL_OR_NAME';
}

// ------------------------------------------------------------------ rows

export interface ImportRow {
  email: string | null;
  firstName: string | null;
  lastName: string | null;
  /** From a mapped full-name column only. */
  fullName: string | null;
  title: string | null;
  companyName: string | null;
  /** Registrable domain from the website column, else from a business email. */
  companyDomain: string | null;
  linkedinUrl: string | null;
  country: string | null;
}

const EMAIL =
  /^[^\s@"<>(),;:]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,63}$/i;
const DOMAIN = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function isValidEmail(value: string): boolean {
  return value.length <= 254 && EMAIL.test(value);
}

/** `https://www.Acme.com/about` → `acme.com`; anything that is not a domain → null. */
export function domainFromWebsite(value: string | null): string | null {
  if (!value) return null;
  let host = value.trim().toLowerCase();
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#:]/)[0] ?? '';
  host = normalizeDomain(host);
  return DOMAIN.test(host) ? host : null;
}

let countryNames: Map<string, string> | null = null;
/** ISO alpha-2 from a code or an English name ("Germany", "de", "United States"). */
export function countryCode(value: string | null): string | null {
  if (!value) return null;
  const v = value.trim();
  if (/^[a-z]{2}$/i.test(v) && (COUNTRY_CODES as readonly string[]).includes(v.toUpperCase())) {
    return v.toUpperCase();
  }
  if (!countryNames) {
    const names = new Intl.DisplayNames(['en'], { type: 'region' });
    countryNames = new Map();
    for (const code of COUNTRY_CODES) {
      const name = names.of(code);
      if (name) countryNames.set(name.toLowerCase(), code);
    }
    for (const [alias, code] of [
      ['usa', 'US'],
      ['united states of america', 'US'],
      ['uk', 'GB'],
      ['england', 'GB'],
      ['great britain', 'GB'],
      ['uae', 'AE'],
    ] as const) {
      countryNames.set(alias, code);
    }
  }
  return countryNames.get(v.toLowerCase()) ?? null;
}

function linkedinUrl(value: string | null): string | null {
  if (!value) return null;
  const raw = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(raw);
    return url.hostname.toLowerCase().endsWith('linkedin.com')
      ? `https://${url.hostname.toLowerCase()}${url.pathname}`
      : null;
  } catch {
    return null;
  }
}

const cell = (value: string | undefined): string | null => {
  const v = value?.trim();
  return v ? v : null;
};

/** One CSV record (header → raw cell) through the mapping, normalised. */
export function normalizeRow(
  record: Readonly<Record<string, string>>,
  mapping: ColumnMapping,
): ImportRow {
  const pick = (field: ImportField): string | null => {
    const column = Object.entries(mapping).find(([, f]) => f === field)?.[0];
    return column === undefined ? null : cell(record[column]);
  };
  const email = pick('email');
  let firstName = pick('firstName');
  let lastName = pick('lastName');
  const full = pick('fullName');
  if (full && !firstName && !lastName) {
    const parts = full.split(/\s+/);
    if (parts.length >= 2) {
      firstName = parts[0]!;
      lastName = parts.slice(1).join(' ');
    }
  }
  const emailDomain = email?.includes('@')
    ? email.slice(email.lastIndexOf('@') + 1).toLowerCase()
    : null;
  const websiteDomain = domainFromWebsite(pick('companyWebsite'));
  const companyDomain =
    websiteDomain ??
    (emailDomain && !isWebmailDomain(emailDomain) ? domainFromWebsite(emailDomain) : null);
  return {
    email,
    firstName,
    lastName,
    // Only an explicit full-name column; a name derived from first + last is not new information
    // for an existing contact (admission derives it for new contacts).
    fullName: full,
    title: pick('title'),
    companyName: pick('companyName'),
    companyDomain,
    linkedinUrl: linkedinUrl(pick('linkedinUrl')),
    country: countryCode(pick('country')),
  };
}

/** DISC-04 AC3 and owner decision 2026-12-03: why a row cannot be imported, or null. */
export function rowProblem(row: ImportRow): ImportRowReason | null {
  const hasName = Boolean(row.fullName || (row.firstName && row.lastName));
  if (!row.email && !hasName) return 'MISSING_EMAIL_AND_NAME';
  if (row.email && !isValidEmail(row.email)) return 'INVALID_EMAIL';
  if (row.email && isWebmailDomain(row.email.slice(row.email.lastIndexOf('@') + 1)))
    return 'WEBMAIL';
  return null;
}

// ------------------------------------------------------------------ output

/**
 * One CSV cell for files we produce (error reports): spreadsheet formulas neutralised with a
 * leading `'` (SECURITY §7.4, TM-08), then quoted when needed.
 */
export function csvCell(value: string | number): string {
  let v = String(value);
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
}

export function csvLine(values: ReadonlyArray<string | number>): string {
  return `${values.map(csvCell).join(',')}\r\n`;
}
