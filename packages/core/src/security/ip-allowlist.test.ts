import { describe, expect, it } from 'vitest';
import { ipAllowed, normalizeIp, parseIpRange } from './ip-allowlist.js';

describe('admin IP allowlist', () => {
  it('matches single addresses and ranges, IPv4 and IPv6', () => {
    const list = ['203.0.113.7', '198.51.100.0/24', '2001:db8:1::/48'];
    for (const ip of ['203.0.113.7', '::ffff:203.0.113.7', '198.51.100.200', '2001:db8:1:2::9'])
      expect(ipAllowed(ip, list), ip).toBe(true);
    for (const ip of ['203.0.113.8', '198.51.101.1', '2001:db8:2::1', '', 'x', undefined])
      expect(ipAllowed(ip, list), String(ip)).toBe(false);
  });

  it('an empty list means nobody', () => {
    expect(ipAllowed('127.0.0.1', [])).toBe(false);
  });

  it('refuses entries that are not addresses, and "everyone"', () => {
    for (const bad of [
      '',
      'home',
      '10.0.0.0/33',
      '10.0.0.0/x',
      '10.0.0.0/8/8',
      '0.0.0.0/0',
      '::/0',
    ])
      expect(parseIpRange(bad), bad).toBeNull();
    expect(parseIpRange('10.0.0.0/8')).toEqual({ address: '10.0.0.0', prefix: 8, family: 'ipv4' });
  });

  it('normalises IPv4-mapped IPv6 addresses', () => {
    expect(normalizeIp('::ffff:10.1.2.3')).toBe('10.1.2.3');
    expect(normalizeIp('::1')).toBe('::1');
    expect(normalizeIp(undefined)).toBe('');
  });
});
