/**
 * XML sitemaps (sitemaps.org): a `urlset` lists pages, a `sitemapindex` lists further sitemaps.
 * A tolerant, pure extractor of `<loc>` values: sitemaps are simple, and a malformed one only
 * costs us candidate URLs, never correctness (every URL is re-validated by the crawler).
 */

export const MAX_SITEMAP_URLS = 500;
export const MAX_CHILD_SITEMAPS = 3;

export interface ParsedSitemap {
  kind: 'urlset' | 'index' | 'unknown';
  locs: string[];
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decodeXml(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(amp|lt|gt|quot|apos);/g, (_m, name: string) => ENTITIES[name] ?? '')
    .replace(/&#(\d+);/g, (_m, code: string) => String.fromCodePoint(Number(code)))
    .trim();
}

export function parseSitemap(xml: string, limit = MAX_SITEMAP_URLS): ParsedSitemap {
  const kind = /<sitemapindex[\s>]/i.test(xml)
    ? 'index'
    : /<urlset[\s>]/i.test(xml)
      ? 'urlset'
      : 'unknown';
  const locs: string[] = [];
  const pattern = /<loc>([\s\S]*?)<\/loc>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml)) !== null && locs.length < limit) {
    const loc = decodeXml(match[1] ?? '');
    if (loc) locs.push(loc);
  }
  return { kind, locs };
}
