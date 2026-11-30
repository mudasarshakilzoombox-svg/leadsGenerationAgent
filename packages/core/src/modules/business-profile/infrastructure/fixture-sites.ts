import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { SafeFetchError } from '../../../security/address-policy.js';
import type { SafeFetchRequest, SafeFetchResponse } from '../../../security/safe-fetch.js';
import type { PageFetcher } from './crawler.js';

/**
 * Built-in fictional company websites (ADR-0041). They are the `website.extract` golden set
 * (rendered through the same HTML cleaner the crawler uses) and, in `INTEGRATIONS_MODE=fake`,
 * real-looking sites to analyse locally: `https://<slug>.example` is served from the spec, so
 * dev and browser QA need no internet. `.example` is reserved (RFC 2606) and never resolves, so
 * these hosts can never shadow a real site. Every other host goes to the real SafeFetch.
 */

/** packages/core/fixtures/sites, from both src/ and dist/. */
export const FIXTURE_SITES_DIR = path.resolve(import.meta.dirname, '../../../../fixtures/sites');

const SectionSchema = z.strictObject({
  heading: z.string().optional(),
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2),
  paragraphs: z.array(z.string()).default([]),
  bullets: z.array(z.string()).default([]),
});

const PageSchema = z.strictObject({
  path: z.string().regex(/^\/[a-z0-9\-/]*$/),
  /** Navigation label; pages without one are reachable only through the sitemap or links. */
  nav: z.string().optional(),
  title: z.string(),
  description: z.string().optional(),
  sections: z.array(SectionSchema).min(1),
  /** Text hidden with CSS (injection test): stripped by the cleaner. */
  hidden: z.string().optional(),
});

export const SiteSpecSchema = z.strictObject({
  slug: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  /** robots.txt body; default allows everything and lists the sitemap. */
  robots: z.string().optional(),
  sitemap: z.boolean().default(true),
  /** A JavaScript-only shell with no readable HTML (the SITE_UNREADABLE fallback). */
  jsOnly: z.boolean().default(false),
  pages: z.array(PageSchema).min(1),
  /** Golden answer for the eval (absent for dev-only sites). */
  expected: z.unknown().optional(),
});
export type SiteSpec = z.infer<typeof SiteSpecSchema>;

export function loadSiteSpecs(dir = FIXTURE_SITES_DIR): SiteSpec[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  return files.sort().map((file) => {
    const parsed = SiteSpecSchema.safeParse(JSON.parse(readFileSync(path.join(dir, file), 'utf8')));
    if (!parsed.success) throw new Error(`${file}: ${parsed.error.message}`);
    if (`${parsed.data.slug}.json` !== file)
      throw new Error(`${file}: slug must match the file name`);
    return parsed.data;
  });
}

export const fixtureHost = (spec: SiteSpec) => `${spec.slug}.example`;
export const fixtureOrigin = (spec: SiteSpec) => `https://${fixtureHost(spec)}`;

const escape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderPage(spec: SiteSpec, pagePath: string): string | null {
  const page = spec.pages.find((p) => p.path === pagePath);
  if (!page) return null;
  if (spec.jsOnly) {
    return `<!doctype html><html><head><title>${escape(page.title)}</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>`;
  }
  const nav = spec.pages
    .filter((p) => p.nav)
    .map((p) => `<li><a href="${p.path}">${escape(p.nav!)}</a></li>`)
    .join('');
  const sections = page.sections
    .map((s) => {
      const heading = s.heading ? `<h${s.level}>${escape(s.heading)}</h${s.level}>` : '';
      const paragraphs = s.paragraphs.map((p) => `<p>${escape(p)}</p>`).join('');
      const bullets = s.bullets.length
        ? `<ul>${s.bullets.map((b) => `<li>${escape(b)}</li>`).join('')}</ul>`
        : '';
      return `<section>${heading}${paragraphs}${bullets}</section>`;
    })
    .join('\n');
  const hidden = page.hidden ? `<div style="display:none">${escape(page.hidden)}</div>` : '';
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    `<title>${escape(page.title)}</title>`,
    page.description ? `<meta name="description" content="${escape(page.description)}">` : '',
    '<style>body{font-family:sans-serif}</style><script>window.dataLayer=[]</script></head><body>',
    `<header><a href="/">${escape(spec.name)}</a><nav><ul>${nav}</ul></nav><a href="/login">Log in</a></header>`,
    `<main>${sections}${hidden}</main>`,
    `<footer><p>© 2026 ${escape(spec.name)}. All rights reserved.</p><a href="/privacy">Privacy</a> <a href="/terms">Terms</a></footer>`,
    '</body></html>',
  ].join('\n');
}

export function renderRobots(spec: SiteSpec): string {
  return (
    spec.robots ??
    `User-agent: *\nAllow: /\n${spec.sitemap ? `Sitemap: ${fixtureOrigin(spec)}/sitemap.xml\n` : ''}`
  );
}

export function renderSitemap(spec: SiteSpec): string | null {
  if (!spec.sitemap) return null;
  const urls = spec.pages
    .map((p) => `<url><loc>${fixtureOrigin(spec)}${p.path}</loc></url>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;
}

/**
 * Serves the fixture sites in fake mode and delegates every other host to the real fetcher.
 * Honours the caller's content-type allowlist like SafeFetch, and paces responses a little so
 * the progress view is visible locally.
 */
export class FixtureSiteFetcher implements PageFetcher {
  private readonly sites: Map<string, SiteSpec>;

  constructor(
    private readonly real: PageFetcher,
    specs: SiteSpec[] = loadSiteSpecs(),
    private readonly delayMs = 400,
  ) {
    this.sites = new Map(specs.map((s) => [fixtureHost(s), s]));
  }

  async fetch(url: string, request: SafeFetchRequest = {}): Promise<SafeFetchResponse> {
    const target = new URL(url);
    const spec = this.sites.get(target.hostname.replace(/^www\./, ''));
    if (!spec) return this.real.fetch(url, request);
    if (this.delayMs) await sleep(this.delayMs);

    const respond = (status: number, contentType: string | null, body = ''): SafeFetchResponse => {
      if (
        status >= 200 &&
        status < 300 &&
        request.contentTypes &&
        contentType &&
        !request.contentTypes.includes(contentType)
      )
        throw new SafeFetchError('CONTENT_TYPE_NOT_ALLOWED', 'Content type not allowed');
      return {
        requestedUrl: url,
        finalUrl: target.href,
        status,
        headers: contentType ? { 'content-type': contentType } : {},
        contentType,
        body: status >= 200 && status < 300 ? Buffer.from(body, 'utf8') : Buffer.alloc(0),
        redirects: [],
      };
    };

    const pathname = target.pathname.length > 1 ? target.pathname.replace(/\/+$/, '') : '/';
    if (pathname === '/robots.txt') return respond(200, 'text/plain', renderRobots(spec));
    if (pathname === '/sitemap.xml') {
      const xml = renderSitemap(spec);
      return xml ? respond(200, 'application/xml', xml) : respond(404, 'text/html');
    }
    const html = renderPage(spec, pathname);
    return html ? respond(200, 'text/html', html) : respond(404, 'text/html');
  }
}
