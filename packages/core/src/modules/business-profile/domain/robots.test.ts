import { describe, expect, it } from 'vitest';
import { ALLOW_ALL, DISALLOW_ALL, parseRobots, robotsFromResponse } from './robots.js';

describe('robots.txt (RFC 9309)', () => {
  it('applies the * group when no group names our bot', () => {
    const robots = parseRobots('User-agent: *\nDisallow: /private\nAllow: /private/ok');
    expect(robots.isAllowed('/')).toBe(true);
    expect(robots.isAllowed('/private')).toBe(false);
    expect(robots.isAllowed('/private/page')).toBe(false);
    expect(robots.isAllowed('/private/ok')).toBe(true); // longer Allow wins
  });

  it('prefers the group naming our product token, case-insensitively', () => {
    const robots = parseRobots(
      'User-agent: *\nDisallow: /\n\nUser-agent: LeadGenAgentBot\nDisallow: /admin',
    );
    expect(robots.isAllowed('/about')).toBe(true);
    expect(robots.isAllowed('/admin/x')).toBe(false);
  });

  it('does not treat a partial token as ours', () => {
    const robots = parseRobots('User-agent: bot\nDisallow: /\n\nUser-agent: *\nAllow: /');
    expect(robots.isAllowed('/')).toBe(true);
  });

  it('merges consecutive user-agent lines into one group', () => {
    const robots = parseRobots('User-agent: OtherBot\nUser-agent: *\nDisallow: /x');
    expect(robots.isAllowed('/x')).toBe(false);
  });

  it('supports * and $ wildcards', () => {
    const robots = parseRobots('User-agent: *\nDisallow: /*.pdf$\nDisallow: /tmp*/cache');
    expect(robots.isAllowed('/files/report.pdf')).toBe(false);
    expect(robots.isAllowed('/files/report.pdf.html')).toBe(true);
    expect(robots.isAllowed('/tmp123/cache/a')).toBe(false);
  });

  it('allows on a tie between Allow and Disallow of equal length', () => {
    expect(parseRobots('User-agent: *\nDisallow: /page\nAllow: /page').isAllowed('/page')).toBe(
      true,
    );
  });

  it('ignores comments, empty Disallow and unknown keys; collects sitemaps', () => {
    const robots = parseRobots(
      '# hello\nUser-agent: * # all\nDisallow:\nFoo: bar\nSitemap: https://a.example/sitemap.xml',
    );
    expect(robots.isAllowed('/anything')).toBe(true);
    expect(robots.sitemaps).toEqual(['https://a.example/sitemap.xml']);
  });

  it('caps Crawl-delay at 5 seconds', () => {
    expect(parseRobots('User-agent: *\nCrawl-delay: 30').crawlDelaySeconds).toBe(5);
    expect(parseRobots('User-agent: *\nCrawl-delay: 2').crawlDelaySeconds).toBe(2);
    expect(parseRobots('User-agent: *\nDisallow:').crawlDelaySeconds).toBeNull();
  });

  it('always allows /robots.txt itself', () => {
    expect(parseRobots('User-agent: *\nDisallow: /').isAllowed('/robots.txt')).toBe(true);
  });

  it('maps fetch outcomes: 2xx parse, 4xx allow all, 5xx and unreachable disallow all', () => {
    expect(
      robotsFromResponse({ status: 200, body: 'User-agent: *\nDisallow: /' }).isAllowed('/'),
    ).toBe(false);
    expect(robotsFromResponse({ status: 404, body: '' })).toBe(ALLOW_ALL);
    expect(robotsFromResponse({ status: 403, body: '' })).toBe(ALLOW_ALL);
    expect(robotsFromResponse({ status: 503, body: '' })).toBe(DISALLOW_ALL);
    expect(robotsFromResponse('unreachable')).toBe(DISALLOW_ALL);
  });
});
