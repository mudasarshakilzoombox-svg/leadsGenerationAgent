import { createHmac } from 'node:crypto';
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
