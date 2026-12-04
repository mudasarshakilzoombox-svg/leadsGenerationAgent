import { createHmac } from 'node:crypto';
import { SuppressionDomainSchema, SuppressionEmailSchema } from '@lga/contracts';
import { normalizeEmail } from '../../identity/domain/index.js';

// Pure suppression helpers (CMP-01, DATABASE_DESIGN §2, ADR-0047). No I/O.

/**
 * `suppressions.email_hash`: HMAC-SHA256 of the normalised address with EMAIL_HASH_PEPPER, so a
 * suppression can outlive the address itself (erasure keeps only the hash).
 */
export function suppressionEmailHash(email: string, pepper: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(
    createHmac('sha256', pepper).update(normalizeEmail(email), 'utf8').digest(),
  );
}

/** Lower-case registrable form of a domain or of an address's domain part. */
export function normalizeDomain(value: string): string {
  const host = value.includes('@') ? value.slice(value.lastIndexOf('@') + 1) : value;
  return host
    .trim()
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/\.$/, '');
}

/**
 * The domain itself and every parent domain with at least two labels, so a suppression of
 * `acme.com` also covers `eu.acme.com` and `mail.eu.acme.com`.
 */
export function domainAndParents(domain: string): string[] {
  const labels = normalizeDomain(domain).split('.').filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i <= labels.length - 2; i++) out.push(labels.slice(i).join('.'));
  return out;
}

/** True when `domain` is `suppressed` or a subdomain of it. */
export function domainMatches(domain: string, suppressed: string): boolean {
  const d = normalizeDomain(domain);
  const s = normalizeDomain(suppressed);
  return d === s || d.endsWith(`.${s}`);
}

export type SuppressionValue =
  { kind: 'EMAIL'; email: string } | { kind: 'DOMAIN'; domain: string };

/**
 * One CSV cell as an address or a domain (CMP-01 AC1 bulk upload): a value with "@" must be a
 * valid address; anything else must be a bare domain ("https://", paths and "www." are dropped).
 * Returns null when the value is neither.
 */
export function classifySuppressionValue(raw: string): SuppressionValue | null {
  const value = raw.trim().replace(/^mailto:/i, '');
  if (!value) return null;
  if (value.includes('@')) {
    const email = SuppressionEmailSchema.safeParse(value);
    return email.success ? { kind: 'EMAIL', email: email.data } : null;
  }
  const host = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0] ?? '';
  const domain = SuppressionDomainSchema.safeParse(host);
  return domain.success ? { kind: 'DOMAIN', domain: domain.data } : null;
}
