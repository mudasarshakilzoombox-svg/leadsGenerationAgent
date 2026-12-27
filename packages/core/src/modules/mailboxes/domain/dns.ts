import type { DnsProblem, DnsRecordResult } from '@lga/contracts';

// SPF, DKIM, DMARC and MX evaluation for sending domains (PRD MBX-04, 07 §9). Pure: the
// DomainDnsChecker does the lookups and hands the TXT strings in.

/** RFC 7208 §4.6.4: at most 10 DNS-querying terms across the whole include tree. */
export const SPF_LOOKUP_LIMIT = 10;

const problem = (code: string, text: string): DnsProblem => ({ code, text });

export function isSpfRecord(txt: string): boolean {
  return /^v=spf1(\s|$)/i.test(txt.trim());
}

export interface SpfTerm {
  qualifier: '+' | '-' | '~' | '?';
  /** Lower-cased mechanism or modifier name: include, a, mx, ip4, all, redirect, … */
  name: string;
  value: string | null;
}

export function parseSpf(record: string): SpfTerm[] {
  return record
    .trim()
    .split(/\s+/)
    .slice(1)
    .filter(Boolean)
    .map((raw) => {
      const modifier = /^([a-z][a-z0-9_.-]*)=(.*)$/i.exec(raw);
      if (modifier)
        return { qualifier: '+', name: modifier[1]!.toLowerCase(), value: modifier[2]! };
      const q = /^[+\-~?]/.test(raw) ? (raw[0] as SpfTerm['qualifier']) : '+';
      const body = /^[+\-~?]/.test(raw) ? raw.slice(1) : raw;
      const sep = body.search(/[:/]/);
      const name = (sep === -1 ? body : body.slice(0, sep)).toLowerCase();
      const value = sep === -1 ? null : body.slice(sep + (body[sep] === ':' ? 1 : 0));
      return { qualifier: q, name, value };
    });
}

/** The terms of one record that cost a DNS lookup, and the domains to follow. */
export function spfLookups(record: string): { follow: string[]; cost: number } {
  const follow: string[] = [];
  let cost = 0;
  for (const t of parseSpf(record)) {
    if (t.name === 'include' || t.name === 'redirect') {
      cost++;
      if (t.value && !t.value.includes('%')) follow.push(t.value.toLowerCase().replace(/\.$/, ''));
    } else if (t.name === 'a' || t.name === 'mx' || t.name === 'ptr' || t.name === 'exists') {
      cost++;
    }
  }
  return { follow, cost };
}

export interface SpfInput {
  /** All TXT strings at the domain apex (the lookup failed → null). */
  txt: string[] | null;
  /** DNS lookups of the whole tree, counted by the checker's walk (root terms included). */
  lookups: number;
  /** Every domain reached through include/redirect, lower-cased. */
  reached: ReadonlySet<string>;
  /** The provider's documented include, when known. */
  expectedInclude: string | null;
}

export function evaluateSpf(input: SpfInput): DnsRecordResult {
  if (input.txt === null) {
    return {
      status: 'UNKNOWN',
      found: [],
      problems: [problem('DNS_LOOKUP_FAILED', 'The DNS lookup failed. Try again later.')],
      advisories: [],
    };
  }
  const records = input.txt.filter(isSpfRecord);
  const result: DnsRecordResult = { status: 'PASS', found: records, problems: [], advisories: [] };
  if (records.length === 0) {
    result.status = 'MISSING';
    result.problems.push(problem('SPF_MISSING', 'There is no SPF record.'));
    return result;
  }
  if (records.length > 1) {
    result.status = 'FAIL';
    result.problems.push(
      problem('SPF_MULTIPLE', 'There are several SPF records. Merge them into one.'),
    );
    return result;
  }
  const terms = parseSpf(records[0]!);
  const all = terms.find((t) => t.name === 'all');
  if (all?.qualifier === '+') {
    result.status = 'FAIL';
    result.problems.push(
      problem('SPF_PLUS_ALL', 'The record ends in +all, which lets anyone send as this domain.'),
    );
  }
  if (input.lookups > SPF_LOOKUP_LIMIT) {
    result.status = 'FAIL';
    result.problems.push(
      problem(
        'SPF_TOO_MANY_LOOKUPS',
        `The record needs ${input.lookups} DNS lookups; the limit is ${SPF_LOOKUP_LIMIT}. Remove includes you no longer use.`,
      ),
    );
  }
  if (input.expectedInclude) {
    const expected = input.expectedInclude.toLowerCase();
    if (!input.reached.has(expected)) {
      result.status = 'FAIL';
      result.problems.push(
        problem('SPF_PROVIDER_MISSING', `The record does not include ${expected}.`),
      );
    }
  } else {
    result.advisories.push(
      problem(
        'SPF_PROVIDER_UNKNOWN',
        'Make sure the record includes your mail provider (ask them for the include).',
      ),
    );
  }
  if (!all && !terms.some((t) => t.name === 'redirect')) {
    result.advisories.push(problem('SPF_NO_ALL', 'Add ~all at the end of the record.'));
  } else if (all?.qualifier === '?') {
    result.advisories.push(problem('SPF_NEUTRAL', 'Use ~all instead of ?all.'));
  }
  return result;
}

export function parseTags(txt: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const part of txt.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    if (key && !tags.has(key)) tags.set(key, part.slice(eq + 1).trim());
  }
  return tags;
}

export interface DkimLookup {
  selector: string;
  /** TXT strings at `<selector>._domainkey.<domain>`; null when the lookup failed. */
  txt: string[] | null;
}

/**
 * PASS with at least one `v=DKIM1` key with a non-empty `p=` (07 §9). When no key is found but a
 * selector's lookup failed, the result is UNKNOWN, not FAIL or MISSING: providers publish empty
 * rotation slots (Hostinger's hostingermail-b/-c) next to the live key, and the selector we could
 * not read may be the one that holds it.
 */
export function evaluateDkim(lookups: DkimLookup[]): DnsRecordResult & { selector: string | null } {
  let revoked: string | null = null;
  const failed: string[] = [];
  for (const { selector, txt } of lookups) {
    if (txt === null) {
      failed.push(selector);
      continue;
    }
    for (const record of txt) {
      const tags = parseTags(record);
      const v = tags.get('v');
      if (v !== undefined && v.toUpperCase() !== 'DKIM1') continue;
      if (!tags.has('p') && v === undefined) continue;
      const p = (tags.get('p') ?? '').replace(/\s+/g, '');
      if (p) {
        return {
          status: 'PASS',
          selector,
          found: [`${selector}: ${record.length > 80 ? `${record.slice(0, 77)}...` : record}`],
          problems: [],
          advisories: [],
        };
      }
      revoked = selector;
    }
  }
  if (failed.length > 0) {
    return {
      status: 'UNKNOWN',
      selector: null,
      found: [],
      problems: [
        problem(
          'DNS_LOOKUP_FAILED',
          failed.length === lookups.length
            ? 'The DNS lookup failed. Try again later.'
            : `The DNS lookup for selector ${failed[0]} failed. Try again later.`,
        ),
      ],
      advisories: [],
    };
  }
  if (revoked) {
    return {
      status: 'FAIL',
      selector: revoked,
      found: [`${revoked}: (empty key)`],
      problems: [
        problem('DKIM_REVOKED', `The DKIM key at selector ${revoked} is empty (revoked).`),
      ],
      advisories: [],
    };
  }
  return {
    status: 'MISSING',
    selector: null,
    found: [],
    problems: [
      problem(
        'DKIM_MISSING',
        `No DKIM key was found at the selectors we checked (${lookups.map((l) => l.selector).join(', ')}).`,
      ),
    ],
    advisories: [],
  };
}

/** DMARC (07 §9): a `v=DMARC1` record with `p=`; `p=none` passes with an advisory. */
export function evaluateDmarc(txt: string[] | null): DnsRecordResult & { policy: string | null } {
  if (txt === null) {
    return {
      status: 'UNKNOWN',
      policy: null,
      found: [],
      problems: [problem('DNS_LOOKUP_FAILED', 'The DNS lookup failed. Try again later.')],
      advisories: [],
    };
  }
  const records = txt.filter((t) => /^v=DMARC1\s*(;|$)/i.test(t.trim()));
  if (records.length === 0) {
    return {
      status: 'MISSING',
      policy: null,
      found: [],
      problems: [problem('DMARC_MISSING', 'There is no DMARC record at _dmarc.')],
      advisories: [],
    };
  }
  if (records.length > 1) {
    return {
      status: 'FAIL',
      policy: null,
      found: records,
      problems: [problem('DMARC_MULTIPLE', 'There are several DMARC records. Keep one.')],
      advisories: [],
    };
  }
  const policy = parseTags(records[0]!).get('p')?.toLowerCase() ?? null;
  if (!policy || !['none', 'quarantine', 'reject'].includes(policy)) {
    return {
      status: 'FAIL',
      policy: null,
      found: records,
      problems: [problem('DMARC_NO_POLICY', 'The DMARC record has no valid p= policy.')],
      advisories: [],
    };
  }
  return {
    status: 'PASS',
    policy,
    found: records,
    problems: [],
    advisories:
      policy === 'none'
        ? [
            problem(
              'DMARC_POLICY_NONE',
              'p=none only monitors. Once your mail passes, change it to p=quarantine.',
            ),
          ]
        : [],
  };
}

/** MX (07 §9): present, so replies can arrive. A null MX (`.`) means the domain takes no mail. */
export function evaluateMx(hosts: string[] | null): DnsRecordResult {
  if (hosts === null) {
    return {
      status: 'UNKNOWN',
      found: [],
      problems: [problem('DNS_LOOKUP_FAILED', 'The DNS lookup failed. Try again later.')],
      advisories: [],
    };
  }
  const real = hosts.filter((h) => h && h !== '.');
  if (real.length === 0 && hosts.length > 0) {
    return {
      status: 'FAIL',
      found: hosts,
      problems: [
        problem('MX_NULL', 'The domain says it accepts no mail, so replies would bounce.'),
      ],
      advisories: [],
    };
  }
  if (real.length === 0) {
    return {
      status: 'MISSING',
      found: [],
      problems: [problem('MX_MISSING', 'There are no MX records, so replies cannot arrive.')],
      advisories: [],
    };
  }
  return { status: 'PASS', found: real, problems: [], advisories: [] };
}

/** A pass for consumer domains, whose DNS the provider manages (owner decision 2026-12-05). */
export function managedResult(managedBy: string): DnsRecordResult {
  return {
    status: 'PASS',
    found: [],
    problems: [],
    advisories: [problem('MANAGED_BY_PROVIDER', `Managed by ${managedBy}.`)],
  };
}
