import { describe, expect, it } from 'vitest';
import { classifyPage, isExcludedPath, MAX_PAGES, prioritise } from './pages.js';
import { isSameSite, normalisePageUrl, siteKeyOf, siteScopeOf } from './site-scope.js';
import { parseSitemap } from './sitemap.js';

describe('page classification', () => {
  it.each([
    ['/', '', 'HOME'],
    ['/about-us', '', 'ABOUT'],
    ['/company/team', '', 'ABOUT'],
    ['/pricing', '', 'PRICING'],
    ['/case-studies/acme', '', 'CASE_STUDY'],
    ['/customers', '', 'CASE_STUDY'],
    ['/services/audits', '', 'SERVICE'],
    ['/practice-areas', '', 'SERVICE'],
    ['/product', '', 'PRODUCT'],
    ['/features', '', 'PRODUCT'],
    ['/contact', '', 'CONTACT'],
    ['/blog/how-to', '', 'BLOG'],
    ['/2025/09/some-post', '', 'BLOG'],
    ['/x7', 'Our pricing', 'PRICING'],
    ['/insurance', '', 'OTHER'],
  ])('%s (%s) → %s', (path, anchor, type) => {
    expect(classifyPage(path, anchor)).toBe(type);
  });

  it('excludes assets, logins and carts', () => {
    expect(isExcludedPath('/files/brochure.pdf')).toBe(true);
    expect(isExcludedPath('/login')).toBe(true);
    expect(isExcludedPath('/cart')).toBe(true);
    expect(isExcludedPath('/wp-admin/x')).toBe(true);
    expect(isExcludedPath('/services')).toBe(false);
  });
});

describe('prioritise', () => {
  const c = (path: string, depth = 1) => {
    const url = `https://a.example${path}`;
    return { url, pageType: classifyPage(path), depth };
  };

  it('orders home, about, offerings, pricing, case studies, contact, other, blog last', () => {
    const picked = prioritise([
      c('/blog/a'),
      c('/contact'),
      c('/random'),
      c('/customers'),
      c('/pricing'),
      c('/services'),
      c('/about'),
      c('/', 0),
    ]).map((p) => new URL(p.url).pathname);
    expect(picked).toEqual([
      '/',
      '/about',
      '/services',
      '/pricing',
      '/customers',
      '/contact',
      '/random',
      '/blog/a',
    ]);
  });

  it('caps at 25 and keeps product pages from crowding out the rest', () => {
    const many = Array.from({ length: 300 }, (_, i) => c(`/products/item-${i}`));
    const picked = prioritise([...many, c('/about'), c('/pricing'), c('/contact')]);
    expect(picked).toHaveLength(MAX_PAGES);
    const paths = picked.map((p) => new URL(p.url).pathname);
    expect(paths).toEqual(expect.arrayContaining(['/about', '/pricing', '/contact']));
  });

  it('de-duplicates, keeping the shallowest depth and the most specific type', () => {
    const picked = prioritise([
      { url: 'https://a.example/x', pageType: 'OTHER', depth: 2 },
      { url: 'https://a.example/x', pageType: 'PRICING', depth: 1 },
    ]);
    expect(picked).toEqual([{ url: 'https://a.example/x', pageType: 'PRICING', depth: 1 }]);
  });

  it('ranks legal and career pages after other pages', () => {
    const picked = prioritise([c('/privacy'), c('/careers'), c('/team-events')]);
    expect(new URL(picked.at(-1)!.url).pathname).not.toBe('/team-events');
  });
});

describe('site scope', () => {
  it('treats www and the bare host as one site, other subdomains as other sites', () => {
    const scope = siteScopeOf(new URL('https://www.Acme.example/path/'));
    expect(scope.siteKey).toBe('acme.example');
    expect(scope.startUrl).toBe('https://www.acme.example/path');
    expect(isSameSite(scope, new URL('https://acme.example/about'))).toBe(true);
    expect(isSameSite(scope, new URL('http://www.acme.example/'))).toBe(true);
    expect(isSameSite(scope, new URL('https://blog.acme.example/'))).toBe(false);
    expect(isSameSite(scope, new URL('https://acme.example.evil.test/'))).toBe(false);
    expect(siteKeyOf('WWW.Example.COM.')).toBe('example.com');
  });

  it('normalises links: no hash, no query, no trailing slash or index file', () => {
    const base = new URL('https://a.example/dir/page');
    expect(normalisePageUrl('../about/?utm_source=x#team', base)?.href).toBe(
      'https://a.example/about',
    );
    expect(normalisePageUrl('/index.html', base)?.href).toBe('https://a.example/');
    expect(normalisePageUrl('mailto:hi@a.example', base)).toBeNull();
    expect(normalisePageUrl('javascript:alert(1)', base)).toBeNull();
    expect(normalisePageUrl('https://user:pw@a.example/', base)).toBeNull();
  });
});

describe('sitemap', () => {
  it('reads urlset locations with entities and CDATA', () => {
    const parsed = parseSitemap(
      '<?xml version="1.0"?><urlset><url><loc> https://a.example/?a=1&amp;b=2 </loc></url><url><loc><![CDATA[https://a.example/x]]></loc></url></urlset>',
    );
    expect(parsed).toEqual({
      kind: 'urlset',
      locs: ['https://a.example/?a=1&b=2', 'https://a.example/x'],
    });
  });

  it('recognises a sitemap index and caps the number of URLs', () => {
    expect(
      parseSitemap(
        '<sitemapindex><sitemap><loc>https://a.example/s1.xml</loc></sitemap></sitemapindex>',
      ).kind,
    ).toBe('index');
    const many = `<urlset>${'<url><loc>https://a.example/p</loc></url>'.repeat(900)}</urlset>`;
    expect(parseSitemap(many).locs).toHaveLength(500);
    expect(parseSitemap('not xml').kind).toBe('unknown');
  });
});
