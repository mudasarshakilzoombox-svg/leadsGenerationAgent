import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type AddressInfo, connect } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Resolver } from '../../../security/address-policy.js';
import { type Dialer, noHostThrottle, SafeFetch } from '../../../security/safe-fetch.js';
import { type CrawledPageResult, CrawlError, WebsiteCrawler } from './crawler.js';

// A local server stands in for several websites (by Host header). The fake resolver maps their
// names to public addresses (and evil.example.com to a private one); the fake dialer routes the
// validated address to the local server. The SafeFetch policy under test is the real one.

const PUBLIC = '93.184.216.34';
const requests: string[] = [];
let inFlight = 0;
let maxInFlight = 0;
let server: Server;
let port = 0;

const html = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body><nav><a href="/">Home</a></nav><main>${body}</main></body></html>`;
const words = (topic: string) =>
  `<h1>${topic}</h1><p>${`This page explains ${topic.toLowerCase()} for our customers in detail. `.repeat(4)}</p>`;

function site(host: string, path: string, res: ServerResponse): void {
  const send = (
    status: number,
    type: string,
    body: string,
    headers: Record<string, string> = {},
  ) => {
    res.writeHead(status, { 'content-type': type, ...headers });
    res.end(body);
  };
  if (host === 'site.example.com') {
    if (path === '/robots.txt')
      return send(
        200,
        'text/plain',
        'User-agent: *\nDisallow: /secret\nSitemap: http://site.example.com/sitemap.xml',
      );
    if (path === '/sitemap.xml')
      return send(
        200,
        'application/xml',
        '<sitemapindex><sitemap><loc>http://site.example.com/sitemap-pages.xml</loc></sitemap><sitemap><loc>http://other.example.org/sitemap.xml</loc></sitemap></sitemapindex>',
      );
    if (path === '/sitemap-pages.xml') {
      const paths = [
        '/about',
        '/pricing',
        '/secret/plan',
        '/big',
        '/brochure',
        '/moved',
        '/offsite',
        '/private',
        '/blog/news-1',
        '/missing',
        '/customers',
        '/products/a-copy',
      ];
      for (let i = 0; i < 40; i++) paths.push(`/products/p-${i}`);
      return send(
        200,
        'application/xml',
        `<urlset>${paths.map((p) => `<url><loc>http://site.example.com${p}</loc></url>`).join('')}</urlset>`,
      );
    }
    if (path === '/')
      return send(
        200,
        'text/html',
        html(
          'Site | Home',
          `${words('Home')}<a href="/services">Our services</a><a href="/contact">Contact</a><a href="/login">Log in</a><a href="mailto:x@site.example.com">Mail</a><a href="http://blog.site.example.com/">Blog</a>`,
        ),
      );
    if (path === '/big') return send(200, 'text/html', `<p>${'x'.repeat(3 * 1024 * 1024)}</p>`);
    if (path === '/brochure') return send(200, 'application/pdf', '%PDF');
    if (path === '/moved') return send(301, 'text/html', '', { location: '/about-us' });
    if (path === '/offsite')
      return send(302, 'text/html', '', { location: 'http://other.example.org/' });
    if (path === '/private')
      return send(302, 'text/html', '', { location: 'http://evil.example.com/' });
    if (path === '/missing') return send(404, 'text/html', 'nope');
    // Same text as /products/p-0: de-duplicated by content hash.
    if (path === '/products/a-copy')
      return send(200, 'text/html', html('Copy', words('Product p-0')));
    const name = path.split('/').pop()!;
    return send(
      200,
      'text/html',
      html(name, words(path.startsWith('/products/') ? `Product ${name}` : name)),
    );
  }
  if (host === 'down.example.com') return send(503, 'text/plain', 'maintenance');
  if (host === 'blocked.example.com') {
    if (path === '/robots.txt')
      return send(200, 'text/plain', 'User-agent: LeadGenAgentBot\nDisallow: /');
  }
  if (host === 'forbid.example.com') {
    if (path === '/robots.txt') return send(404, 'text/html', 'none');
    return send(403, 'text/html', 'forbidden');
  }
  if (host === 'js.example.com') {
    if (path === '/robots.txt') return send(404, 'text/plain', '');
    return send(
      200,
      'text/html',
      '<html><head><title>App</title><script src="/app.js"></script></head><body><div id="root"></div></body></html>',
    );
  }
  if (host === 'moving.example.com') {
    if (path === '/robots.txt') return send(404, 'text/plain', '');
    return send(301, 'text/html', '', { location: 'http://site.example.com/' });
  }
  send(404, 'text/html', 'unknown');
}

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const host = (req.headers.host ?? '').split(':')[0]!;
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    requests.push(`${host}${path}`);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    res.on('finish', () => inFlight--);
    setTimeout(() => site(host, path, res), 15);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  requests.length = 0;
  maxInFlight = 0;
});

const resolver: Resolver = (host) =>
  Promise.resolve([
    { address: host === 'evil.example.com' ? '10.0.0.5' : PUBLIC, family: 4 as const },
  ]);
const dialer: Dialer = () => connect({ host: '127.0.0.1', port });
const crawler = () =>
  new WebsiteCrawler(
    new SafeFetch({
      userAgent: 'LeadGenAgentBot/1.0 (+test)',
      resolver,
      dialer,
      throttle: noHostThrottle,
    }),
  );

async function crawl(url: string) {
  const fetched: CrawledPageResult[] = [];
  const discovered: number[] = [];
  const result = await crawler().crawl(url, {
    discovered: (n) => {
      discovered.push(n);
      return Promise.resolve();
    },
    fetched: (p) => {
      fetched.push(p);
      return Promise.resolve();
    },
  });
  return { ...result, fetched, discovered };
}

describe('WebsiteCrawler', () => {
  it('reads up to 25 same-site pages in priority order and respects robots.txt', async () => {
    const { pages, fetched, discovered } = await crawl('http://site.example.com/');
    expect(pages).toHaveLength(25);
    expect(fetched).toHaveLength(25);
    expect(discovered[0]).toBeGreaterThan(1);
    const paths = pages.map((p) => new URL(p.url).pathname);
    expect(paths[0]).toBe('/');
    expect(paths).toEqual(
      expect.arrayContaining(['/about', '/services', '/pricing', '/customers', '/contact']),
    );
    // robots.txt Disallow, logins, mail links and other sites are never requested.
    expect(requests).not.toContain('site.example.com/secret/plan');
    expect(requests).not.toContain('site.example.com/login');
    expect(requests.some((r) => r.startsWith('blog.site.example.com'))).toBe(false);
    expect(requests).not.toContain('other.example.org/sitemap.xml');
    expect(pages.find((p) => p.pageType === 'HOME')?.title).toBe('Site | Home');
  });

  it('skips oversized pages, non-HTML, 404s, off-site and private-address redirects', async () => {
    const { pages } = await crawl('http://site.example.com/');
    const urls = pages.map((p) => p.url);
    expect(urls.some((u) => u.endsWith('/big'))).toBe(false);
    expect(urls.some((u) => u.endsWith('/brochure'))).toBe(false);
    expect(urls.some((u) => u.endsWith('/missing'))).toBe(false);
    expect(urls.some((u) => u.includes('other.example.org'))).toBe(false);
    // The private address is refused by SafeFetch before any connection is made.
    expect(requests.some((r) => r.startsWith('evil.example.com'))).toBe(false);
  });

  it('follows same-site redirects and de-duplicates identical pages', async () => {
    const { pages } = await crawl('http://site.example.com/');
    const hashes = pages.map((p) => p.contentHash);
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(pages.filter((p) => p.title === 'Copy')).toHaveLength(0);
  });

  it('keeps at most 2 requests in flight per site', async () => {
    await crawl('http://site.example.com/');
    expect(maxInFlight).toBeLessThanOrEqual(2);
  });

  it('adopts the new site when the home page redirects elsewhere', async () => {
    const { startUrl, pages } = await crawl('http://moving.example.com/');
    expect(startUrl).toBe('http://site.example.com/');
    expect(pages.length).toBeGreaterThan(5);
  });

  it.each([
    ['http://down.example.com/', 'SITE_UNREACHABLE'],
    ['http://blocked.example.com/', 'SITE_BLOCKED'],
    ['http://forbid.example.com/', 'SITE_BLOCKED'],
    ['http://js.example.com/', 'SITE_UNREADABLE'],
    ['http://evil.example.com/', 'SITE_UNREACHABLE'],
  ])('%s fails with %s', async (url, code) => {
    const error = await crawl(url).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CrawlError);
    expect((error as CrawlError).code).toBe(code);
  });
});
