import { Resolver } from 'node:dns/promises';
import type { Redis } from 'ioredis';

// DNS lookups for sending-domain checks (07 §9, INTEGRATIONS §6.5): Node's resolver, cached 10
// minutes in Valkey. No third-party DNS service. A fake serves dev and tests.
//
// Two tries (4 s, then 8 s as c-ares doubles the timeout): a cold DKIM record behind a CNAME to
// the mail host's DNS (Hostinger's hostingermail-a, for example) often misses a single 5 s try
// while the recursive resolver follows the chain, then answers at once. ~12 s worst case keeps
// the synchronous Re-check bounded.

export interface MailDnsResolver {
  /** TXT strings at `name` (chunks joined). [] when there are none; null when the lookup failed. */
  txt(name: string): Promise<string[] | null>;
  /** MX exchange hosts. [] when there are none; null when the lookup failed. */
  mx(name: string): Promise<string[] | null>;
}

export const MAIL_DNS_RESOLVER = Symbol('MAIL_DNS_RESOLVER');

const QUERY_TIMEOUT_MS = 4_000;
const QUERY_TRIES = 2;
const CACHE_SECONDS = 600;
/** Answers that mean "no such record", not "the lookup failed". */
const EMPTY = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN']);

export class NodeMailDnsResolver implements MailDnsResolver {
  private readonly resolver = new Resolver({ timeout: QUERY_TIMEOUT_MS, tries: QUERY_TRIES });

  constructor(
    private readonly redis: Redis | null,
    private readonly cachePrefix: string,
    /** MAIL_DNS_SERVERS; empty = the system resolver. */
    servers: readonly string[] = [],
  ) {
    if (servers.length > 0) this.resolver.setServers([...servers]);
  }

  txt(name: string): Promise<string[] | null> {
    return this.cached('txt', name, async () =>
      (await this.resolver.resolveTxt(name)).map((chunks) => chunks.join('')),
    );
  }

  mx(name: string): Promise<string[] | null> {
    return this.cached('mx', name, async () =>
      (await this.resolver.resolveMx(name))
        .sort((a, b) => a.priority - b.priority)
        .map((r) => r.exchange.toLowerCase()),
    );
  }

  private async cached(
    type: string,
    name: string,
    lookup: () => Promise<string[]>,
  ): Promise<string[] | null> {
    const key = `${this.cachePrefix}:${type}:${name.toLowerCase()}`;
    const hit = await this.redis?.get(key).catch(() => null);
    if (hit) return JSON.parse(hit) as string[];
    let answer: string[];
    try {
      answer = await lookup();
    } catch (error) {
      const code = (error as { code?: string }).code ?? '';
      if (!EMPTY.has(code)) return null;
      answer = [];
    }
    await this.redis?.set(key, JSON.stringify(answer), 'EX', CACHE_SECONDS).catch(() => undefined);
    return answer;
  }
}

/**
 * Fake DNS for INTEGRATIONS_MODE=fake and tests. Records set with `set()` win; otherwise the
 * domain name picks a scenario so the UI can be exercised:
 *   *healthy*  SPF (Google include), DKIM `google`, DMARC p=reject, MX
 *   *partial*  SPF only, DMARC p=none, no DKIM
 *   *broken*   two SPF records, DKIM revoked, no DMARC
 *   anything else: MX only (SPF, DKIM and DMARC missing)
 */
export class FakeMailDnsResolver implements MailDnsResolver {
  private readonly records = new Map<string, string[] | null>();
  /** Every lookup, for tests. */
  readonly lookups: string[] = [];

  set(type: 'txt' | 'mx', name: string, values: string[] | null): void {
    this.records.set(`${type}:${name.toLowerCase()}`, values);
  }

  clear(): void {
    this.records.clear();
  }

  txt(name: string): Promise<string[] | null> {
    return Promise.resolve(this.answer('txt', name));
  }

  mx(name: string): Promise<string[] | null> {
    return Promise.resolve(this.answer('mx', name));
  }

  private answer(type: 'txt' | 'mx', rawName: string): string[] | null {
    const name = rawName.toLowerCase();
    this.lookups.push(`${type}:${name}`);
    const key = `${type}:${name}`;
    if (this.records.has(key)) return this.records.get(key) ?? null;
    const apex = name.replace(/^(_dmarc|[^.]+\._domainkey)\./, '');
    const scenario = apex.includes('healthy')
      ? 'healthy'
      : apex.includes('partial')
        ? 'partial'
        : apex.includes('broken')
          ? 'broken'
          : 'bare';
    if (type === 'mx') return scenario === 'broken' ? [] : [`mx1.${apex}`];
    if (name === '_spf.google.com') return ['v=spf1 include:_netblocks.google.com ~all'];
    if (name.endsWith('._domainkey.' + apex)) {
      const selector = name.slice(0, name.indexOf('._domainkey.'));
      if (scenario === 'healthy' && selector === 'google') return ['v=DKIM1; k=rsa; p=MIIBfake'];
      if (scenario === 'broken' && selector === 'default') return ['v=DKIM1; p='];
      return [];
    }
    if (name.startsWith('_dmarc.')) {
      if (scenario === 'healthy') return ['v=DMARC1; p=reject'];
      if (scenario === 'partial') return ['v=DMARC1; p=none'];
      return [];
    }
    if (scenario === 'healthy' || scenario === 'partial') {
      return ['v=spf1 include:_spf.google.com ~all'];
    }
    if (scenario === 'broken') return ['v=spf1 -all', 'v=spf1 include:_spf.google.com ~all'];
    return [];
  }
}
