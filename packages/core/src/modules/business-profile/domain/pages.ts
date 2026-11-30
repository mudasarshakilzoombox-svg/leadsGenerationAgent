/**
 * Page classification and crawl priority (BIZ-02 AC1): home, about, products/services, pricing,
 * case studies, contact first; blog last. Pure: works on URLs and anchor text only.
 */

export const PAGE_TYPES = [
  'HOME',
  'ABOUT',
  'PRODUCT',
  'SERVICE',
  'PRICING',
  'CASE_STUDY',
  'BLOG',
  'CONTACT',
  'OTHER',
] as const;
export type PageType = (typeof PAGE_TYPES)[number];

export const MAX_PAGES = 25;

/** Lower is fetched first. */
export const PAGE_PRIORITY: Record<PageType, number> = {
  HOME: 0,
  ABOUT: 1,
  PRODUCT: 2,
  SERVICE: 2,
  PRICING: 3,
  CASE_STUDY: 4,
  CONTACT: 5,
  OTHER: 6,
  BLOG: 7,
};

/** Per-type caps on the first pass, so 300 product pages cannot crowd out the about page. */
const TYPE_CAPS: Record<PageType, number> = {
  HOME: 1,
  ABOUT: 3,
  PRODUCT: 8,
  SERVICE: 8,
  PRICING: 2,
  CASE_STUDY: 4,
  CONTACT: 1,
  OTHER: 4,
  BLOG: 2,
};

const KEYWORDS: Array<[Exclude<PageType, 'HOME' | 'OTHER'>, RegExp]> = [
  ['PRICING', /\b(pricing|prices?|plans?|rates|fees|packages)\b/],
  [
    'CASE_STUDY',
    /\b(case[- ]?stud(y|ies)|customers?|customer[- ]stories|success[- ]stories|testimonials?|clients|portfolio|our[- ]work|results)\b/,
  ],
  ['ABOUT', /\b(about([- ]us)?|company|team|who[- ]we[- ]are|our[- ]story|mission|leadership)\b/],
  ['CONTACT', /\b(contact([- ]us)?|get[- ]in[- ]touch|locations?|visit[- ]us)\b/],
  [
    'SERVICE',
    /\b(services?|what[- ]we[- ]do|solutions?|offerings?|practice[- ]areas?|treatments?|expertise|capabilities)\b/,
  ],
  [
    'PRODUCT',
    /\b(products?|features?|platform|shop|store|catalog(ue)?|collections?|integrations?|how[- ]it[- ]works)\b/,
  ],
  ['BLOG', /\b(blog|news|articles?|insights|posts?|press|stories|journal)\b/],
];

/** Pages never worth reading for a business profile. */
const EXCLUDED_PATH =
  /\b(log[- ]?in|sign[- ]?(in|up)|register|cart|basket|checkout|account|my-account|wp-admin|wp-login|admin|feed|rss|search|tag|author|cdn-cgi)\b/;
const LOW_VALUE_PATH =
  /\b(privacy|terms|legal|cookies?|imprint|gdpr|accessibility|sitemap|careers?|jobs)\b/;
const ASSET_EXTENSION =
  /\.(pdf|jpe?g|png|gif|webp|avif|svg|ico|css|js|mjs|json|xml|txt|zip|gz|rar|mp[34]|mov|avi|webm|woff2?|ttf|eot|docx?|xlsx?|pptx?|csv|ics)$/i;

export function isExcludedPath(pathname: string): boolean {
  const path = pathname.toLowerCase();
  return ASSET_EXTENSION.test(path) || EXCLUDED_PATH.test(path.replace(/[/_.]/g, ' '));
}

/** Classify a page by its path, then by the link text that pointed to it. */
export function classifyPage(pathname: string, anchorText = ''): PageType {
  const path = pathname.toLowerCase();
  if (path === '/' || path === '') return 'HOME';
  const words = path.replace(/[/_.]/g, ' ');
  if (/\b(19|20)\d{2}\b/.test(words) && /\b(19|20)\d{2} \d{1,2}\b/.test(words)) return 'BLOG';
  for (const [type, pattern] of KEYWORDS) if (pattern.test(words)) return type;
  const anchor = anchorText.toLowerCase();
  if (anchor) for (const [type, pattern] of KEYWORDS) if (pattern.test(anchor)) return type;
  return 'OTHER';
}

export interface Candidate {
  /** Normalised absolute URL. */
  url: string;
  pageType: PageType;
  /** 0 = start page, 1 = linked from it or listed in the sitemap, 2 = one more hop. */
  depth: number;
}

function rank(candidate: Candidate): [number, number, number, number, string] {
  const path = new URL(candidate.url).pathname;
  const lowValue = LOW_VALUE_PATH.test(path.toLowerCase().replace(/[/_.]/g, ' ')) ? 1 : 0;
  const segments = path.split('/').filter(Boolean).length;
  return [
    PAGE_PRIORITY[candidate.pageType] + lowValue * 10,
    candidate.depth,
    segments,
    path.length,
    candidate.url,
  ];
}

function compare(a: Candidate, b: Candidate): number {
  const ra = rank(a);
  const rb = rank(b);
  for (let i = 0; i < ra.length; i++) {
    const x = ra[i]!;
    const y = rb[i]!;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

/**
 * De-duplicate, drop excluded pages, order by priority and pick at most `limit`. The first pass
 * respects per-type caps; leftover slots are filled in priority order.
 */
export function prioritise(candidates: Candidate[], limit = MAX_PAGES): Candidate[] {
  const byUrl = new Map<string, Candidate>();
  for (const c of candidates) {
    if (isExcludedPath(new URL(c.url).pathname)) continue;
    const seen = byUrl.get(c.url);
    byUrl.set(
      c.url,
      seen
        ? {
            url: c.url,
            depth: Math.min(seen.depth, c.depth),
            // A specific class (from a better path or anchor) beats OTHER.
            pageType: seen.pageType === 'OTHER' ? c.pageType : seen.pageType,
          }
        : c,
    );
  }
  const sorted = [...byUrl.values()].sort(compare);
  const picked: Candidate[] = [];
  const counts = new Map<PageType, number>();
  const rest: Candidate[] = [];
  for (const c of sorted) {
    const n = counts.get(c.pageType) ?? 0;
    if (picked.length < limit && n < TYPE_CAPS[c.pageType]) {
      picked.push(c);
      counts.set(c.pageType, n + 1);
    } else {
      rest.push(c);
    }
  }
  for (const c of rest) {
    if (picked.length >= limit) break;
    picked.push(c);
  }
  return picked.sort(compare);
}
