import { describe, expect, it } from 'vitest';
import {
  classifySuppressionValue,
  domainAndParents,
  domainMatches,
  normalizeDomain,
  suppressionEmailHash,
} from './index.js';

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

describe('classifySuppressionValue (CMP-01 AC1 bulk upload)', () => {
  it('reads addresses and domains, dropping schemes, paths and www', () => {
    expect(classifySuppressionValue(' Jane.Doe@Acme.com ')).toEqual({
      kind: 'EMAIL',
      email: 'jane.doe@acme.com',
    });
    expect(classifySuppressionValue('mailto:ops@acme.com')).toEqual({
      kind: 'EMAIL',
      email: 'ops@acme.com',
    });
    expect(classifySuppressionValue('acme.com')).toEqual({ kind: 'DOMAIN', domain: 'acme.com' });
    expect(classifySuppressionValue('https://www.Acme.co.uk/about?x=1')).toEqual({
      kind: 'DOMAIN',
      domain: 'acme.co.uk',
    });
  });

  it('rejects values that are neither', () => {
    for (const v of ['', '   ', 'not a domain', 'jane@', '@acme.com', 'localhost', '1234']) {
      expect(classifySuppressionValue(v)).toBeNull();
    }
  });
});
