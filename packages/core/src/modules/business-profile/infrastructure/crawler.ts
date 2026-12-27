import { setTimeout as sleep } from 'node:timers/promises';
import { SafeFetchError } from '../../../security/address-policy.js';
import type { SafeFetchRequest, SafeFetchResponse } from '../../../security/safe-fetch.js';
import { MIN_READABLE_CHARS } from '../domain/analysis-state.js';
import {
  type Candidate,
  classifyPage,
  MAX_PAGES,
  type PageType,
  prioritise,
} from '../domain/pages.js';
import { DISALLOW_ALL, type Robots, robotsFromResponse } from '../domain/robots.js';
import { isSameSite, normalisePageUrl, siteScopeOf, type SiteScope } from '../domain/site-scope.js';
import { MAX_CHILD_SITEMAPS, MAX_SITEMAP_URLS, parseSitemap } from '../domain/sitemap.js';
import { extractPageText, type PageLink } from './html-text.js';

/**
 * Website crawler (BIZ-02 AC1, SECURITY.md §7): every request goes through SafeFetch (SSRF
 * policy, size and time caps, 1 request/second per host). robots.txt is respected, at most 25
 * same-site pages are read in priority order, at most 2 at a time, and no JavaScript is ever run.
 */

export type PageFetcher = {
  fetch(url: string, request?: SafeFetchRequest): Promise<SafeFetchResponse>;
};

export type CrawlErrorCode = 'SITE_BLOCKED' | 'SITE_UNREACHABLE' | 'SITE_UNREADABLE';

export class CrawlError extends Error {
  constructor(readonly code: CrawlErrorCode) {
    super(code);
    this.name = 'CrawlError';
  }
}

export interface CrawledPageResult {
  url: string;
  pageType: PageType;
  title: string | null;
  text: string;
  contentHash: string;
  httpStatus: number;
  hiddenTextFound: boolean;
}

export interface CrawlProgress {
  /** Number of pages the crawl plans to read (including the home page). */
  discovered(count: number): Promise<void>;
  /** One page read and cleaned. */
  fetched(page: CrawledPageResult): Promise<void>;
}

export interface CrawlOptions {
  maxPages?: number;
  /** Pages in flight per site (the "per-domain concurrency"). */
  concurrency?: number;
  /** Stop starting new page fetches after this long; what was read is kept. */
  budgetMs?: number;
  workspaceId?: string | null;
  signal?: AbortSignal;
}

const HTML_TYPES = ['text/html', 'application/xhtml+xml'] as const;
const XML_TYPES = ['application/xml', 'text/xml', 'text/plain'] as const;
const ROBOTS_MAX_BYTES = 512 * 1024;

export class WebsiteCrawler {
  constructor(private readonly fetcher: PageFetcher) {}

  async crawl(
    startUrl: string,
    progress: CrawlProgress,
    options: CrawlOptions = {},
  ): Promise<{ pages: CrawledPageResult[]; startUrl: string }> {
    const maxPages = options.maxPages ?? MAX_PAGES;
    const concurrency = options.concurrency ?? 2;
    const deadline = Date.now() + (options.budgetMs ?? 150_000);
    const base: SafeFetchRequest = {
      workspaceId: options.workspaceId ?? null,
      ...(options.signal ? { signal: options.signal } : {}),
    };
    let scope = siteScopeOf(new URL(startUrl));

    // 1. robots.txt: unreachable or 5xx → assume complete disallow (RFC 9309 §2.3.1.4).
    let robots = await this.robots(scope, base);
    if (robots === DISALLOW_ALL) throw new CrawlError('SITE_UNREACHABLE');

    // 2. The home page. A redirect to another site (the business moved) adopts that site.
    if (!robots.isAllowed(new URL(scope.startUrl).pathname)) throw new CrawlError('SITE_BLOCKED');
    let home: SafeFetchResponse;
    try {
      home = await this.fetcher.fetch(scope.startUrl, { ...base, contentTypes: HTML_TYPES });
    } catch (error) {
      throw new CrawlError(
        error instanceof SafeFetchError && error.reason === 'CONTENT_TYPE_NOT_ALLOWED'
          ? 'SITE_UNREADABLE'
          : 'SITE_UNREACHABLE',
      );
    }
    if ([401, 403, 451].includes(home.status)) throw new CrawlError('SITE_BLOCKED');
    if (home.status < 200 || home.status >= 300) throw new CrawlError('SITE_UNREACHABLE');
    const finalHome = normalisePageUrl(home.finalUrl, new URL(home.finalUrl));
    if (finalHome && !isSameSite(scope, finalHome)) {
      scope = siteScopeOf(finalHome);
      robots = await this.robots(scope, base);
      if (robots === DISALLOW_ALL) throw new CrawlError('SITE_UNREACHABLE');
    }

    const pages: CrawledPageResult[] = [];
    const seenUrls = new Set<string>();
    const seenHashes = new Set<string>();
    const homePage = this.toPage(finalHome?.href ?? scope.startUrl, 'HOME', home);
    seenUrls.add(homePage.page.url);
    seenUrls.add(scope.startUrl);
    const crawlDelayMs = (robots.crawlDelaySeconds ?? 0) * 1000;

    // 3. Candidates: links on the home page and the sitemap(s).
    const sitemapUrls = await this.sitemapUrls(scope, robots, base);
    const discoveredAt1 = [
      ...this.candidatesFrom(scope, homePage.links, 1),
      ...sitemapUrls.flatMap((u) => {
        const url = normalisePageUrl(u, new URL(scope.startUrl));
        return url && isSameSite(scope, url)
          ? [{ url: url.href, pageType: classifyPage(url.pathname), depth: 1 }]
          : [];
      }),
    ].filter((c) => !seenUrls.has(c.url) && robots.isAllowed(new URL(c.url).pathname));

    let planned = prioritise(discoveredAt1, maxPages - 1);
    await progress.discovered(1 + planned.length);
    pages.push(homePage.page);
    seenHashes.add(homePage.page.contentHash);
    await progress.fetched(homePage.page);

    // 4. Read the planned pages, 2 at a time; then one more hop if the site is small.
    const linksFound: PageLink[] = [];
    const readAll = async (list: Candidate[]) => {
      const queue = [...list];
      let lastStart = 0;
      const worker = async () => {
        while (queue.length && pages.length < maxPages && Date.now() < deadline) {
          const next = queue.shift()!;
          if (seenUrls.has(next.url)) continue;
          seenUrls.add(next.url);
          if (crawlDelayMs) {
            const wait = lastStart + crawlDelayMs - Date.now();
            lastStart = Math.max(Date.now(), lastStart + crawlDelayMs);
            if (wait > 0) await sleep(wait);
          }
          const read = await this.readPage(scope, next, base);
          if (!read || seenHashes.has(read.page.contentHash) || pages.length >= maxPages) continue;
          seenHashes.add(read.page.contentHash);
          seenUrls.add(read.page.url);
          pages.push(read.page);
          linksFound.push(...read.links);
          await progress.fetched(read.page);
        }
      };
      await Promise.all(Array.from({ length: concurrency }, worker));
    };
    await readAll(planned);

    // Slots left by skipped pages (404, too large, blocked): fill them from the candidates not
    // tried yet plus the links found one hop further.
    if (pages.length < maxPages && Date.now() < deadline) {
      const more = [...discoveredAt1, ...this.candidatesFrom(scope, linksFound, 2)].filter(
        (c) => !seenUrls.has(c.url) && robots.isAllowed(new URL(c.url).pathname),
      );
      planned = prioritise(more, maxPages - pages.length);
      if (planned.length) {
        await progress.discovered(pages.length + planned.length);
        await readAll(planned);
      }
    }

    const readable = pages.reduce((n, p) => n + p.text.length, 0);
    if (readable < MIN_READABLE_CHARS) throw new CrawlError('SITE_UNREADABLE');
    return { pages, startUrl: scope.startUrl };
  }

  /**
   * One company's home page only (ENR-04 homepage facts, ADR-0050): robots.txt respected, the
   * page read through the same fetcher and cleaner as a crawl, and the final URL after redirects
   * returned (facts may cite only that URL, AIC-OUT-14). No sitemap, no other pages.
   */
  async readHomepage(
    startUrl: string,
    options: Pick<CrawlOptions, 'workspaceId' | 'signal'> = {},
  ): Promise<CrawledPageResult> {
    const base: SafeFetchRequest = {
      workspaceId: options.workspaceId ?? null,
      ...(options.signal ? { signal: options.signal } : {}),
    };
    let scope = siteScopeOf(new URL(startUrl));
    let robots = await this.robots(scope, base);
    if (robots === DISALLOW_ALL) throw new CrawlError('SITE_UNREACHABLE');
    if (!robots.isAllowed(new URL(scope.startUrl).pathname)) throw new CrawlError('SITE_BLOCKED');
    let home: SafeFetchResponse;
    try {
      home = await this.fetcher.fetch(scope.startUrl, { ...base, contentTypes: HTML_TYPES });
    } catch (error) {
      throw new CrawlError(
        error instanceof SafeFetchError && error.reason === 'CONTENT_TYPE_NOT_ALLOWED'
          ? 'SITE_UNREADABLE'
          : 'SITE_UNREACHABLE',
      );
    }
    if ([401, 403, 451].includes(home.status)) throw new CrawlError('SITE_BLOCKED');
    if (home.status < 200 || home.status >= 300) throw new CrawlError('SITE_UNREACHABLE');
    const finalHome = normalisePageUrl(home.finalUrl, new URL(home.finalUrl));
    if (finalHome && !isSameSite(scope, finalHome)) {
      // The company moved to another site: its robots.txt must allow the page too.
      scope = siteScopeOf(finalHome);
      robots = await this.robots(scope, base);
      if (robots === DISALLOW_ALL || !robots.isAllowed(finalHome.pathname))
        throw new CrawlError('SITE_BLOCKED');
    }
    const { page } = this.toPage(finalHome?.href ?? scope.startUrl, 'HOME', home);
    if (page.text.length < MIN_READABLE_CHARS) throw new CrawlError('SITE_UNREADABLE');
    return page;
  }

  private async robots(scope: SiteScope, base: SafeFetchRequest): Promise<Robots> {
    try {
      const res = await this.fetcher.fetch(`${scope.origin}/robots.txt`, {
        ...base,
        contentTypes: ['text/plain'],
        maxBytes: ROBOTS_MAX_BYTES,
      });
      return robotsFromResponse({ status: res.status, body: res.body.toString('utf8') });
    } catch (error) {
      // A robots.txt served as HTML is a soft 404 on many sites: no rules, not "unreachable".
      if (error instanceof SafeFetchError && error.reason === 'CONTENT_TYPE_NOT_ALLOWED')
        return robotsFromResponse({ status: 404, body: '' });
      if (error instanceof SafeFetchError && error.reason === 'BODY_TOO_LARGE')
        return robotsFromResponse({ status: 404, body: '' });
      return robotsFromResponse('unreachable');
    }
  }

  private async sitemapUrls(scope: SiteScope, robots: Robots, base: SafeFetchRequest) {
    const roots = robots.sitemaps.length
      ? robots.sitemaps.slice(0, 2)
      : [`${scope.origin}/sitemap.xml`];
    const urls: string[] = [];
    const fetchSitemap = async (url: string) => {
      const target = normalisePageUrl(url, new URL(scope.startUrl));
      if (!target || !isSameSite(scope, target)) return null;
      try {
        const res = await this.fetcher.fetch(url, { ...base, contentTypes: XML_TYPES });
        return res.status >= 200 && res.status < 300
          ? parseSitemap(res.body.toString('utf8'))
          : null;
      } catch {
        return null; // A missing or broken sitemap only costs candidates.
      }
    };
    for (const root of roots) {
      const parsed = await fetchSitemap(root);
      if (!parsed) continue;
      if (parsed.kind === 'index') {
        for (const child of parsed.locs.slice(0, MAX_CHILD_SITEMAPS)) {
          const sub = await fetchSitemap(child);
          if (sub?.kind !== 'index') urls.push(...(sub?.locs ?? []));
        }
      } else {
        urls.push(...parsed.locs);
      }
      if (urls.length >= MAX_SITEMAP_URLS) break;
    }
    return urls.slice(0, MAX_SITEMAP_URLS);
  }

  private candidatesFrom(scope: SiteScope, links: PageLink[], depth: number): Candidate[] {
    const out: Candidate[] = [];
    for (const link of links) {
      const url = normalisePageUrl(link.href, new URL(scope.startUrl));
      if (!url || !isSameSite(scope, url)) continue;
      out.push({ url: url.href, pageType: classifyPage(url.pathname, link.text), depth });
    }
    return out;
  }

  private async readPage(
    scope: SiteScope,
    candidate: Candidate,
    base: SafeFetchRequest,
  ): Promise<{ page: CrawledPageResult; links: PageLink[] } | null> {
    let res: SafeFetchResponse;
    try {
      res = await this.fetcher.fetch(candidate.url, { ...base, contentTypes: HTML_TYPES });
    } catch {
      // Blocked (private-IP redirect), too large, wrong type, timeout: skip this page only.
      return null;
    }
    if (res.status < 200 || res.status >= 300) return null;
    const final = normalisePageUrl(res.finalUrl, new URL(res.finalUrl));
    if (!final || !isSameSite(scope, final)) return null;
    const read = this.toPage(final.href, candidate.pageType, res);
    return read.page.text ? read : null;
  }

  private toPage(url: string, pageType: PageType, res: SafeFetchResponse) {
    const extracted = extractPageText(res.body.toString('utf8'));
    return {
      page: {
        url,
        pageType: pageType === 'OTHER' ? classifyPage(new URL(url).pathname) : pageType,
        title: extracted.title,
        text: extracted.text,
        contentHash: extracted.contentHash,
        httpStatus: res.status,
        hiddenTextFound: extracted.hiddenTextFound,
      },
      links: extracted.links,
    };
  }
}
