/**
 * robots.txt (RFC 9309) for the Website Analyst (SECURITY.md §7: respect robots.txt with our
 * identifiable User-Agent). Pure parser and matcher; the crawler fetches the file via SafeFetch.
 *
 * - Groups naming our product token win; otherwise the `*` groups apply; otherwise allow all.
 * - Longest matching rule wins; on a tie, Allow wins. `*` matches any run, `$` anchors the end.
 * - 2xx: parse. 4xx (missing, forbidden): allow all. 5xx or unreachable: disallow all.
 */

export const ROBOTS_PRODUCT_TOKEN = 'leadgenagentbot';
/** Cap on robots `Crawl-delay` we honour: longer delays would break the 3 minute target. */
export const MAX_CRAWL_DELAY_SECONDS = 5;
const MAX_ROBOTS_LINES = 5_000;

interface Rule {
  allow: boolean;
  pattern: string;
  regex: RegExp;
}

export interface Robots {
  isAllowed(pathAndQuery: string): boolean;
  /** Seconds between requests asked for by the site, capped at MAX_CRAWL_DELAY_SECONDS. */
  crawlDelaySeconds: number | null;
  sitemaps: string[];
  /** 'parsed' | 'allow-all' (4xx) | 'disallow-all' (5xx / unreachable). */
  mode: 'parsed' | 'allow-all' | 'disallow-all';
}

export const ALLOW_ALL: Robots = {
  isAllowed: () => true,
  crawlDelaySeconds: null,
  sitemaps: [],
  mode: 'allow-all',
};

export const DISALLOW_ALL: Robots = {
  isAllowed: (path) => path === '/robots.txt',
  crawlDelaySeconds: null,
  sitemaps: [],
  mode: 'disallow-all',
};

/** Outcome of fetching /robots.txt → the rules to apply. */
export function robotsFromResponse(
  response: { status: number; body: string } | 'unreachable',
): Robots {
  if (response === 'unreachable') return DISALLOW_ALL;
  if (response.status >= 200 && response.status < 300) return parseRobots(response.body);
  if (response.status >= 400 && response.status < 500) return ALLOW_ALL;
  return DISALLOW_ALL;
}

function toRegex(pattern: string): RegExp {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const source = body
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}${anchored ? '$' : ''}`);
}

/** Percent-encode only what RFC 9309 compares on; keep existing escapes. */
function normalisePath(path: string): string {
  try {
    return encodeURI(decodeURI(path));
  } catch {
    return path;
  }
}

export function parseRobots(text: string, productToken = ROBOTS_PRODUCT_TOKEN): Robots {
  interface Group {
    agents: string[];
    rules: Rule[];
    crawlDelay: number | null;
  }
  const groups: Group[] = [];
  const sitemaps: string[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;

  for (const rawLine of text.split(/\r\n|\r|\n/).slice(0, MAX_ROBOTS_LINES)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [], crawlDelay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (key === 'sitemap') {
      if (value) sitemaps.push(value);
      continue;
    }
    if (!current) continue;
    if (key === 'allow' || key === 'disallow') {
      if (!value) continue; // An empty Disallow allows everything: no rule.
      const pattern = normalisePath(
        value.startsWith('/') || value.startsWith('*') ? value : `/${value}`,
      );
      current.rules.push({ allow: key === 'allow', pattern, regex: toRegex(pattern) });
    } else if (key === 'crawl-delay') {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) current.crawlDelay = seconds;
    }
  }

  const ours = groups.filter((g) =>
    g.agents.some((a) => a.replace(/\/.*$/, '').trim() === productToken),
  );
  const selected = ours.length ? ours : groups.filter((g) => g.agents.includes('*'));
  const rules = selected.flatMap((g) => g.rules);
  const delays = selected.map((g) => g.crawlDelay).filter((d): d is number => d !== null);
  const crawlDelaySeconds = delays.length
    ? Math.min(Math.max(...delays), MAX_CRAWL_DELAY_SECONDS)
    : null;

  return {
    mode: 'parsed',
    sitemaps,
    crawlDelaySeconds,
    isAllowed(pathAndQuery: string): boolean {
      if (pathAndQuery === '/robots.txt') return true;
      const path = normalisePath(pathAndQuery || '/');
      let best: Rule | null = null;
      for (const rule of rules) {
        if (!rule.regex.test(path)) continue;
        if (
          !best ||
          rule.pattern.length > best.pattern.length ||
          (rule.pattern.length === best.pattern.length && rule.allow)
        )
          best = rule;
      }
      return best ? best.allow : true;
    },
  };
}
