import type {
  CompanyQuery,
  Department,
  EmployeeRange,
  Industry,
  PeopleQuery,
  RevenueRange,
  Seniority,
} from '@lga/contracts';
import { seniorityFromTitle } from '../people.js';

// Our ICP vocabulary <-> Apollo's (ADR-0056). Pure; unit-tested. Apollo values follow its public
// API docs (https://docs.apollo.io, read 2026-12-07). Apollo's industry filter takes its own tag
// ids, so industries are sent as keyword tags using Apollo's industry names; `pnpm provider:check
// apollo` runs a search for every mapped industry so a name that matches nothing fails loudly.

/** Each of our 60 industries as one or more Apollo industry names (sent as keyword tags). */
export const APOLLO_INDUSTRIES: Readonly<Record<Industry, readonly string[]>> = {
  Accounting: ['accounting'],
  'Advertising and marketing': ['marketing & advertising'],
  Agriculture: ['farming'],
  'Architecture and planning': ['architecture & planning'],
  Automotive: ['automotive'],
  'Aviation and aerospace': ['aviation & aerospace', 'airlines/aviation'],
  Banking: ['banking'],
  Biotechnology: ['biotechnology'],
  Chemicals: ['chemicals'],
  'Civic and social organizations': ['civic & social organization'],
  'Clean energy': ['renewables & environment'],
  Construction: ['construction'],
  Consulting: ['management consulting'],
  'Consumer electronics': ['consumer electronics'],
  'Consumer goods': ['consumer goods'],
  Cybersecurity: ['computer & network security'],
  'E-commerce': ['e-commerce'],
  Education: ['education management', 'higher education', 'e-learning'],
  'Energy and utilities': ['utilities'],
  Engineering: ['mechanical or industrial engineering', 'civil engineering'],
  'Environmental services': ['environmental services'],
  'Entertainment and media': [
    'entertainment',
    'media production',
    'broadcast media',
    'online media',
  ],
  Events: ['events services'],
  'Facilities services': ['facilities services'],
  'Fashion and apparel': ['apparel & fashion'],
  'Financial services': ['financial services'],
  Fintech: ['financial services', 'fintech'],
  'Food and beverages': ['food & beverages', 'food production'],
  Gaming: ['computer games'],
  Government: ['government administration'],
  Healthcare: ['hospital & health care'],
  Hospitality: ['hospitality'],
  'Human resources and staffing': ['human resources', 'staffing & recruiting'],
  'Industrial machinery': ['machinery', 'industrial automation'],
  'Information technology services': ['information technology & services'],
  Insurance: ['insurance'],
  'Investment management': ['investment management'],
  'Legal services': ['legal services', 'law practice'],
  'Logistics and supply chain': ['logistics & supply chain'],
  Manufacturing: ['manufacturing'],
  'Medical devices': ['medical devices'],
  'Mining and metals': ['mining & metals'],
  'Non-profit': ['nonprofit organization management'],
  'Oil and gas': ['oil & energy'],
  'Packaging and containers': ['packaging & containers'],
  Pharmaceuticals: ['pharmaceuticals'],
  'Printing and publishing': ['printing', 'publishing'],
  'Professional services': ['professional services'],
  'Real estate': ['real estate', 'commercial real estate'],
  Research: ['research'],
  Restaurants: ['restaurants'],
  Retail: ['retail'],
  'Security services': ['security & investigations'],
  Software: ['computer software'],
  'Sports and recreation': ['sports', 'recreational facilities & services'],
  Telecommunications: ['telecommunications'],
  Transportation: ['transportation/trucking/railroad'],
  'Travel and tourism': ['leisure, travel & tourism'],
  'Venture capital and private equity': ['venture capital & private equity'],
  Wholesale: ['wholesale'],
};

/** Apollo head-count ranges are "min,max" strings. */
export const APOLLO_HEADCOUNTS: Readonly<Record<EmployeeRange, string>> = {
  '1-10': '1,10',
  '11-50': '11,50',
  '51-200': '51,200',
  '201-500': '201,500',
  '501-1000': '501,1000',
  '1001-5000': '1001,5000',
  '5001-10000': '5001,10000',
  '10001+': '10001,1000000',
};

/** Revenue bounds in US dollars per range (`null`: open). */
const REVENUE_BOUNDS: Readonly<Record<RevenueRange, readonly [number, number | null]>> = {
  '<1M': [0, 1_000_000],
  '1M-10M': [1_000_000, 10_000_000],
  '10M-50M': [10_000_000, 50_000_000],
  '50M-100M': [50_000_000, 100_000_000],
  '100M-500M': [100_000_000, 500_000_000],
  '500M-1B': [500_000_000, 1_000_000_000],
  '1B+': [1_000_000_000, null],
};

export const APOLLO_SENIORITY: Readonly<Record<Seniority, readonly string[]>> = {
  OWNER: ['owner', 'founder'],
  C_LEVEL: ['c_suite'],
  PARTNER: ['partner'],
  VP: ['vp'],
  DIRECTOR: ['director', 'head'],
  MANAGER: ['manager'],
  SENIOR: ['senior'],
  ENTRY: ['entry', 'intern'],
};

const SENIORITY_FROM_APOLLO: ReadonlyMap<string, Seniority> = new Map(
  (Object.entries(APOLLO_SENIORITY) as Array<[Seniority, readonly string[]]>).flatMap(
    ([ours, theirs]) => theirs.map((t) => [t, ours] as const),
  ),
);

/** Apollo's department codes → ours (codes with no good match stay unknown). */
const DEPARTMENT_FROM_APOLLO: Readonly<Record<string, Department>> = {
  c_suite: 'Executive',
  master_sales: 'Sales',
  master_marketing: 'Marketing',
  master_operations: 'Operations',
  master_finance: 'Finance',
  master_human_resources: 'Human resources',
  master_engineering_technical: 'Engineering',
  master_information_technology: 'Information technology',
  master_product_management: 'Product',
  master_design: 'Product',
  master_support: 'Customer success',
  master_legal: 'Legal',
  master_education: 'Education',
  master_medical_health: 'Clinical',
};

const unique = <T>(values: Iterable<T>): T[] => [...new Set(values)];

let regionNames: Intl.DisplayNames | null = null;
let countryCodes: Map<string, string> | null = null;

/** ISO 3166 code → the English country name Apollo filters on. */
export function countryNameOf(code: string): string {
  regionNames ??= new Intl.DisplayNames(['en'], { type: 'region' });
  return regionNames.of(code.toUpperCase()) ?? code;
}

/** Apollo's English country name → ISO code, or null. */
export function countryCodeOf(name: string | null | undefined): string | null {
  if (!name) return null;
  const trimmed = name.trim();
  if (/^[A-Za-z]{2}$/.test(trimmed)) return trimmed.toUpperCase();
  if (!countryCodes) {
    countryCodes = new Map();
    for (let a = 65; a <= 90; a++) {
      for (let b = 65; b <= 90; b++) {
        const code = String.fromCharCode(a, b);
        const label = countryNameOf(code);
        if (label !== code) countryCodes.set(label.toLowerCase(), code);
      }
    }
    countryCodes.set('united states of america', 'US');
  }
  return countryCodes.get(trimmed.toLowerCase()) ?? null;
}

export interface ApolloCompanySearchBody {
  page: number;
  per_page: number;
  organization_locations?: string[];
  organization_not_locations?: string[];
  organization_num_employees_ranges?: string[];
  q_organization_keyword_tags?: string[];
  q_not_organization_keyword_tags?: string[];
  revenue_range?: { min?: number; max?: number };
}

/**
 * Our company query as an Apollo organization search, plus the plan fields Apollo cannot use.
 * Revenue ranges become one span from the lowest to the highest bound. Excluded domains are
 * removed from the results by the adapter (Apollo has no domain exclusion filter).
 */
export function toApolloCompanySearch(
  query: CompanyQuery,
  limit: number,
): { body: ApolloCompanySearchBody; ignored: string[] } {
  const body: ApolloCompanySearchBody = { page: 1, per_page: Math.min(100, Math.max(1, limit)) };
  const ignored: string[] = [];
  if (query.countries.length) body.organization_locations = query.countries.map(countryNameOf);
  if (query.excludeCountries.length) {
    body.organization_not_locations = query.excludeCountries.map(countryNameOf);
  }
  if (query.employeeRanges.length) {
    body.organization_num_employees_ranges = query.employeeRanges.map((r) => APOLLO_HEADCOUNTS[r]);
  }
  // An industry the user both wants and excludes is excluded.
  const exclude = unique(query.excludeIndustries.flatMap((i) => APOLLO_INDUSTRIES[i]));
  const include = unique([
    ...query.industries.flatMap((i) => APOLLO_INDUSTRIES[i]),
    ...query.keywords.map((k) => k.trim().toLowerCase()).filter(Boolean),
  ]).filter((t) => !exclude.includes(t));
  if (include.length) body.q_organization_keyword_tags = include;
  if (exclude.length) body.q_not_organization_keyword_tags = exclude;
  if (query.revenueRanges.length) {
    const bounds = query.revenueRanges.map((r) => REVENUE_BOUNDS[r]);
    const min = Math.min(...bounds.map(([lo]) => lo));
    const max = bounds.some(([, hi]) => hi === null)
      ? null
      : Math.max(...bounds.map(([, hi]) => hi ?? 0));
    body.revenue_range = { ...(min > 0 ? { min } : {}), ...(max !== null ? { max } : {}) };
  }
  if (query.technologies.length) {
    ignored.push('Technologies (Apollo filters by its own technology ids; not used).');
  }
  return { body, ignored };
}

/** True when the search has at least one filter (an unfiltered search would list everyone). */
export function hasCompanyFilter(body: ApolloCompanySearchBody): boolean {
  return Object.keys(body).some((k) => k !== 'page' && k !== 'per_page');
}

/**
 * Persona filters for Apollo's people search: seniorities and title words. Departments have no
 * people-search filter in Apollo's public API; title words narrow by role instead (ADR-0056).
 */
export function toApolloPeople(people: PeopleQuery): {
  person_seniorities?: string[];
  person_titles?: string[];
} {
  const seniorities = unique(people.seniorities.flatMap((s) => APOLLO_SENIORITY[s]));
  const titles = unique(people.titleKeywords.map((t) => t.trim()).filter(Boolean));
  return {
    ...(seniorities.length ? { person_seniorities: seniorities } : {}),
    ...(titles.length ? { person_titles: titles } : {}),
  };
}

/** Our seniority for an Apollo person: the title decides when it is clear, else Apollo's level. */
export function seniorityOf(title: string | null, apollo: string | null): Seniority | null {
  return seniorityFromTitle(title) ?? (apollo ? (SENIORITY_FROM_APOLLO.get(apollo) ?? null) : null);
}

/** Our department from Apollo's department codes (the first one we know). */
export function departmentOf(codes: readonly string[] | null | undefined): Department | null {
  for (const code of codes ?? []) {
    const ours = DEPARTMENT_FROM_APOLLO[code.toLowerCase()];
    if (ours) return ours;
  }
  return null;
}

/** Apollo's industry name → ours (the reverse of `APOLLO_INDUSTRIES`), or null. */
const INDUSTRY_FROM_APOLLO: ReadonlyMap<string, Industry> = new Map(
  (Object.entries(APOLLO_INDUSTRIES) as Array<[Industry, readonly string[]]>).flatMap(
    ([ours, theirs]) => [
      [ours.toLowerCase(), ours] as const,
      ...theirs.map((t) => [t, ours] as const),
    ],
  ),
);

export function industryOf(apollo: string | null | undefined): Industry | null {
  return apollo ? (INDUSTRY_FROM_APOLLO.get(apollo.trim().toLowerCase()) ?? null) : null;
}

/** Apollo's email status → a 0-100 confidence; null when Apollo has no usable address. */
export function confidenceOf(status: string | null | undefined): number | null {
  switch ((status ?? '').toLowerCase()) {
    case 'verified':
      return 95;
    case 'likely to engage':
      return 80;
    case 'extrapolated':
    case 'guessed':
      return 50;
    case 'unverified':
      return 40;
    default:
      return null;
  }
}
