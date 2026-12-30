import { createHmac, timingSafeEqual } from 'node:crypto';

/** Older signed requests are refused (Stripe's own default), so a stolen one cannot be reused. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

/**
 * Checks a `Stripe-Signature` header: `t=<seconds>,v1=<hex>[,v1=…][,other=…]`. The signed text is
 * `<t>.<raw body>` with HMAC-SHA256. There are several `v1` values while a secret is being
 * rotated: one match is enough. Other entries are ignored.
 */
export function verifyStripeSignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
  now: Date = new Date(),
): boolean {
  if (!header || header.length > 4_096) return false;
  let timestamp: string | null = null;
  const candidates: Buffer[] = [];
  for (const part of header.split(',')) {
    const at = part.indexOf('=');
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (name === 't' && /^\d{1,12}$/.test(value)) timestamp ??= value;
    if (name === 'v1' && /^[0-9a-f]{64}$/.test(value)) candidates.push(Buffer.from(value, 'hex'));
  }
  if (timestamp === null || candidates.length === 0) return false;
  const age = Math.abs(now.getTime() / 1000 - Number(timestamp));
  if (age > SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
  // Compare them all: the time taken says nothing about which one was close.
  let valid = false;
  for (const c of candidates) valid = timingSafeEqual(c, expected) || valid;
  return valid;
}

/** Signs like Stripe does, for the fake and for tests. */
export function signStripePayload(rawBody: string, secret: string, now: Date = new Date()): string {
  const t = Math.floor(now.getTime() / 1000);
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')}`;
}
