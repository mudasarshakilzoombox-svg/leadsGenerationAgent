import { describe, expect, it } from 'vitest';
import { domainAndParents, domainMatches, normalizeDomain, suppressionEmailHash } from './index.js';

describe('suppression helpers', () => {
  it('hashes the normalised address with the pepper (HMAC-SHA256, 32 bytes)', () => {
    const a = suppressionEmailHash(
      ' Jane.Doe@Example.com ',
      'pepper-one-0123456789abcdef0123456789',
    );
    const b = suppressionEmailHash('jane.doe@example.com', 'pepper-one-0123456789abcdef0123456789');
    const c = suppressionEmailHash('jane.doe@example.com', 'pepper-two-0123456789abcdef0123456789');
    expect(a).toHaveLength(32);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    expect(Buffer.from(a).equals(Buffer.from(c))).toBe(false);
  });

  it('normalises domains and covers subdomains', () => {
    expect(normalizeDomain('WWW.Acme.com.')).toBe('acme.com');
    expect(normalizeDomain('ceo@Eu.Acme.com')).toBe('eu.acme.com');
    expect(domainAndParents('mail.eu.acme.com')).toEqual([
      'mail.eu.acme.com',
      'eu.acme.com',
      'acme.com',
    ]);
    expect(domainMatches('eu.acme.com', 'acme.com')).toBe(true);
    expect(domainMatches('notacme.com', 'acme.com')).toBe(false);
  });
});
