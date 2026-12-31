import { BlockList, isIP } from 'node:net';

// Which client addresses may use the admin console (08-authentication §10, ADR-0071).

/** `::ffff:127.0.0.1` and `127.0.0.1` are the same client. */
export function normalizeIp(ip: string | undefined): string {
  if (!ip) return '';
  return /^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip) ? ip.slice(7) : ip;
}

export interface IpRange {
  address: string;
  prefix: number;
  family: 'ipv4' | 'ipv6';
}

/** An address or CIDR range, or null. `0.0.0.0/0` and `::/0` are refused: that is no allowlist. */
export function parseIpRange(entry: string): IpRange | null {
  const [raw, bits, ...rest] = entry.trim().split('/');
  const address = normalizeIp(raw);
  const version = isIP(address);
  if (version === 0 || rest.length > 0) return null;
  const max = version === 4 ? 32 : 128;
  if (bits !== undefined && !/^\d{1,3}$/.test(bits)) return null;
  const prefix = bits === undefined ? max : Number(bits);
  if (prefix < 1 || prefix > max) return null;
  return { address, prefix, family: version === 4 ? 'ipv4' : 'ipv6' };
}

export function ipAllowed(clientIp: string | undefined, allowlist: readonly string[]): boolean {
  const ip = normalizeIp(clientIp);
  const version = isIP(ip);
  if (version === 0) return false;
  const family = version === 4 ? 'ipv4' : 'ipv6';
  const list = new BlockList();
  for (const entry of allowlist) {
    const range = parseIpRange(entry);
    if (range?.family === family) list.addSubnet(range.address, range.prefix, range.family);
  }
  return list.check(ip, family);
}
