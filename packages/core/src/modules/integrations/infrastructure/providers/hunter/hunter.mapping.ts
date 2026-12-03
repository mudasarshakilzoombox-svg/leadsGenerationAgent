import type {
  CompanyQuery,
  Department,
  EmployeeRange,
  Industry,
  PeopleQuery,
  Seniority,
} from '@lga/contracts';

// Our ICP vocabulary <-> Hunter's (ADR-0047). Pure; unit-tested. Hunter values come from the
// public API v2 docs (https://hunter.io/api-documentation/v2, industries from
// https://hunter.io/files/industries.json, read 2026-12-02). `pnpm provider:check hunter` sends
// every mapped industry to Discover once, so a renamed Hunter value fails loudly.

/** Each of our 60 industries as one or more Hunter industry names. */
export const HUNTER_INDUSTRIES: Readonly<Record<Industry, readonly string[]>> = {
  Accounting: ['Accounting'],
  'Advertising and marketing': ['Advertising Services', 'Marketing Services'],
  Agriculture: ['Farming, Ranching, Forestry'],
  'Architecture and planning': ['Architecture and Planning'],
  Automotive: ['Motor Vehicle Manufacturing', 'Automotive'],
  'Aviation and aerospace': [
    'Aviation and Aerospace Component Manufacturing',
    'Airlines and Aviation',
    'Aviation & Aerospace',
  ],
  Banking: ['Banking'],
  Biotechnology: ['Biotechnology Research', 'Biotechnology'],
  Chemicals: ['Chemical Manufacturing'],
  'Civic and social organizations': ['Civic and Social Organizations'],
  'Clean energy': ['Renewable Energy Power Generation', 'Renewables & Environment'],
  Construction: ['Construction'],
  Consulting: ['Business Consulting and Services'],
  'Consumer electronics': ['Computers and Electronics Manufacturing', 'Consumer Electronics'],
  'Consumer goods': ['Consumer Goods'],
  Cybersecurity: ['Computer and Network Security'],
  'E-commerce': ['Online and Mail Order Retail'],
  Education: ['Education'],
  'Energy and utilities': ['Utilities'],
  Engineering: ['Engineering Services', 'Mechanical or Industrial Engineering'],
  'Environmental services': ['Environmental Services'],
  'Entertainment and media': [
    'Entertainment Providers',
    'Movies, Videos and Sound',
    'Broadcast Media Production and Distribution',
    'Entertainment',
  ],
  Events: ['Events Services'],
  'Facilities services': ['Facilities Services'],
  'Fashion and apparel': [
    'Apparel Manufacturing',
    'Retail Apparel and Fashion',
    'Apparel and Fashion',
  ],
  'Financial services': ['Financial Services'],
  Fintech: ['Financial Services'],
  'Food and beverages': [
    'Food and Beverage Manufacturing',
    'Food and Beverage Services',
    'Food & Beverages',
  ],
  Gaming: ['Computer Games', 'Mobile Gaming Apps'],
  Government: ['Government Administration'],
  Healthcare: ['Hospitals and Health Care'],
  Hospitality: ['Hospitality'],
  'Human resources and staffing': ['Human Resources Services', 'Staffing and Recruiting'],
  'Industrial machinery': ['Industrial Machinery Manufacturing', 'Machinery Manufacturing'],
  'Information technology services': [
    'IT Services and IT Consulting',
    'Information Technology and Services',
  ],
  Insurance: ['Insurance'],
  'Investment management': ['Investment Management'],
  'Legal services': ['Legal Services', 'Law Practice'],
  'Logistics and supply chain': ['Transportation, Logistics, Supply Chain and Storage'],
  Manufacturing: ['Manufacturing'],
  'Medical devices': ['Medical Equipment Manufacturing', 'Medical Devices'],
  'Mining and metals': ['Mining', 'Primary Metal Manufacturing'],
  'Non-profit': ['Non-profit Organizations', 'Non-profit Organization Management'],
  'Oil and gas': ['Oil and Gas'],
  'Packaging and containers': [
    'Packaging and Containers Manufacturing',
    'Packaging and Containers',
  ],
  Pharmaceuticals: ['Pharmaceutical Manufacturing'],
  'Printing and publishing': ['Printing Services', 'Book and Periodical Publishing'],
  'Professional services': ['Professional Services'],
  'Real estate': ['Real Estate'],
  Research: ['Research Services', 'Research'],
  Restaurants: ['Restaurants'],
  Retail: ['Retail'],
  'Security services': ['Security and Investigations'],
  Software: ['Software Development'],
  'Sports and recreation': [
    'Spectator Sports',
    'Recreational Facilities',
    'Sports Teams and Clubs',
  ],
  Telecommunications: ['Telecommunications'],
  Transportation: [
    'Freight and Package Transportation',
    'Truck Transportation',
    'Transportation/Trucking/Railroad',
  ],
  'Travel and tourism': ['Travel Arrangements', 'Leisure, Travel & Tourism'],
  'Venture capital and private equity': ['Venture Capital and Private Equity Principals'],
  Wholesale: ['Wholesale'],
};

/** Hunter's headcount buckets are the same as ours. */
export const HUNTER_HEADCOUNTS: Readonly<Record<EmployeeRange, string>> = {
  '1-10': '1-10',
  '11-50': '11-50',
  '51-200': '51-200',
  '201-500': '201-500',
  '501-1000': '501-1000',
  '1001-5000': '1001-5000',
  '5001-10000': '5001-10000',
  '10001+': '10001+',
};

export type HunterSeniority = 'junior' | 'senior' | 'executive';

export const HUNTER_SENIORITY: Readonly<Record<Seniority, HunterSeniority>> = {
  C_LEVEL: 'executive',
  VP: 'executive',
  DIRECTOR: 'executive',
  OWNER: 'executive',
  PARTNER: 'executive',
  MANAGER: 'senior',
  SENIOR: 'senior',
  ENTRY: 'junior',
};

export const HUNTER_DEPARTMENT: Readonly<Record<Department, string>> = {
  Executive: 'executive',
  Sales: 'sales',
  Marketing: 'marketing',
  Operations: 'operations',
  Finance: 'finance',
  'Human resources': 'hr',
  Engineering: 'it',
  'Information technology': 'it',
  Product: 'product',
  'Customer success': 'support',
  Legal: 'legal',
  Procurement: 'procurement',
  'Supply chain': 'operations',
  'Research and development': 'research',
  Clinical: 'health',
  Education: 'education',
  Facilities: 'administrative',
  Security: 'it',
};

/** Hunter department → ours (values with no good match stay unknown). */
const DEPARTMENT_FROM_HUNTER: Readonly<Record<string, Department>> = {
  executive: 'Executive',
  it: 'Information technology',
  finance: 'Finance',
  sales: 'Sales',
  legal: 'Legal',
  support: 'Customer success',
  hr: 'Human resources',
  marketing: 'Marketing',
  communication: 'Marketing',
  education: 'Education',
  design: 'Product',
  health: 'Clinical',
  operations: 'Operations',
  product: 'Product',
  research: 'Research and development',
  procurement: 'Procurement',
};

const unique = <T>(values: Iterable<T>): T[] => [...new Set(values)];

/** Hunter allows at most 100 domains in `organization.exclude.domain`. */
export const HUNTER_MAX_EXCLUDED_DOMAINS = 100;

export interface HunterDiscoverBody {
  limit: number;
  headquarters_location?: {
    include?: Array<{ country: string }>;
    exclude?: Array<{ country: string }>;
  };
  industry?: { include?: string[]; exclude?: string[] };
  headcount?: string[];
  keywords?: { include: string[]; match: 'any' };
  organization?: { exclude: { domain: string[] } };
}

/**
 * Our company query as a Hunter Discover body, plus the plan fields Hunter cannot use.
 * Revenue ranges have no Hunter filter; technologies are a paid-only Hunter filter that free
 * plans silently ignore, so we leave them out rather than promise them.
 */
export function toHunterDiscover(
  query: CompanyQuery,
  limit: number,
): { body: HunterDiscoverBody; ignored: string[] } {
  const body: HunterDiscoverBody = { limit };
  const ignored: string[] = [];
  if (query.countries.length || query.excludeCountries.length) {
    body.headquarters_location = {
      ...(query.countries.length
        ? { include: query.countries.map((country) => ({ country })) }
        : {}),
      ...(query.excludeCountries.length
        ? { exclude: query.excludeCountries.map((country) => ({ country })) }
        : {}),
    };
  }
  // An industry the user both wants and excludes is excluded.
  const exclude = unique(query.excludeIndustries.flatMap((i) => HUNTER_INDUSTRIES[i]));
  const include = unique(query.industries.flatMap((i) => HUNTER_INDUSTRIES[i])).filter(
    (i) => !exclude.includes(i),
  );
  if (include.length || exclude.length) {
    body.industry = {
      ...(include.length ? { include } : {}),
      ...(exclude.length ? { exclude } : {}),
    };
  }
  if (query.employeeRanges.length) {
    body.headcount = query.employeeRanges.map((r) => HUNTER_HEADCOUNTS[r]);
  }
  if (query.keywords.length) body.keywords = { include: query.keywords, match: 'any' };
  if (query.excludeDomains.length) {
    body.organization = {
      exclude: { domain: query.excludeDomains.slice(0, HUNTER_MAX_EXCLUDED_DOMAINS) },
    };
    if (query.excludeDomains.length > HUNTER_MAX_EXCLUDED_DOMAINS) {
      ignored.push(
        `Hunter excludes the first ${HUNTER_MAX_EXCLUDED_DOMAINS} excluded domains in the search; the rest are skipped after it.`,
      );
    }
  }
  if (query.revenueRanges.length) ignored.push('Revenue range (Hunter has no revenue filter).');
  if (query.technologies.length) {
    ignored.push('Technologies (a paid-only Hunter filter; not used).');
  }
  return { body, ignored };
}

/** True when the Discover body has at least one filter (Hunter needs a filter or a query). */
export function hasDiscoverFilter(body: HunterDiscoverBody): boolean {
  return Object.keys(body).some((k) => k !== 'limit');
}

export function toHunterPeople(people: PeopleQuery): { seniority?: string; department?: string } {
  const seniority = unique(people.seniorities.map((s) => HUNTER_SENIORITY[s]));
  const department = unique(people.departments.map((d) => HUNTER_DEPARTMENT[d]));
  return {
    // All three levels selected is the same as no filter.
    ...(seniority.length && seniority.length < 3 ? { seniority: seniority.join(',') } : {}),
    ...(department.length ? { department: department.join(',') } : {}),
  };
}

const TITLE_RULES: ReadonlyArray<[RegExp, Seniority]> = [
  [/\b(co-?founder|founder|owner|proprietor)\b/i, 'OWNER'],
  [/\b(chief|ceo|cto|cfo|coo|cmo|cio|cro|ciso|cpo|cco|president)\b/i, 'C_LEVEL'],
  [/\b(evp|svp|vp|vice[\s-]president)\b/i, 'VP'],
  [/\bpartner\b/i, 'PARTNER'],
  [/\b(director|head of)\b/i, 'DIRECTOR'],
  [/\b(manager|team lead|lead)\b/i, 'MANAGER'],
  [/\b(intern|junior|assistant|associate|trainee|coordinator)\b/i, 'ENTRY'],
];

/**
 * Our seniority for a Hunter contact: the title decides when it is clear, otherwise Hunter's
 * coarse level (junior → Entry, senior → Senior, executive → Director).
 */
export function seniorityFrom(title: string | null, hunter: string | null): Seniority | null {
  if (title) {
    for (const [pattern, seniority] of TITLE_RULES) {
      if (pattern.test(title)) return seniority;
    }
  }
  switch (hunter) {
    case 'junior':
      return 'ENTRY';
    case 'senior':
      return 'SENIOR';
    case 'executive':
      return 'DIRECTOR';
    default:
      return null;
  }
}

export function departmentFrom(hunter: string | null): Department | null {
  return hunter ? (DEPARTMENT_FROM_HUNTER[hunter.toLowerCase()] ?? null) : null;
}
