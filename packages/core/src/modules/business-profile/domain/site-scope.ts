/**
 * Same-site rules for the Website Analyst (BIZ-02 AC1: "up to 25 pages on the same site").
 * A site is one host, with or without `www.`. Other subdomains (blog.example.com) are other
 * sites. Pure: no I/O.
 */

export interface SiteScope {
  /** Normalised start URL (no hash, no query, no trailing slash except the root). */
  startUrl: string;
  origin: string;
  /** Host without a leading `www.`, lower case: also the profile's `domain`. */
  siteKey: string;
}

/** Host without a leading `www.`, lower case. */
export function siteKeyOf(host: string): string {
  return host
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^www\./, '');
}

export function siteScopeOf(url: URL): SiteScope {
  const normalised = normalisePageUrl(url.href, url);
  if (!normalised) throw new Error('Not an http(s) URL');
  return { startUrl: normalised.href, origin: normalised.origin, siteKey: siteKeyOf(url.hostname) };
}

export function isSameSite(scope: SiteScope, url: URL): boolean {
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    siteKeyOf(url.hostname) === scope.siteKey
  );
}

/**
 * Resolve a link against its page and normalise it for de-duplication: http(s) only, no hash,
 * no query (tracking and pagination parameters), no trailing slash except the root, no default
 * index file. Returns null for links we never follow (mailto:, javascript:, data:, tel:).
 */
export function normalisePageUrl(raw: string, base: URL): URL | null {
  let url: URL;
  try {
    url = new URL(raw.trim(), base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  url.hash = '';
  url.search = '';
  url.hostname = url.hostname.toLowerCase();
  let path = url.pathname.replace(/\/{2,}/g, '/');
  path = path.replace(/\/index\.(html?|php)$/i, '/');
  if (path.length > 1) path = path.replace(/\/+$/, '');
  url.pathname = path || '/';
  return url;
}
