import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

// Time-based one-time codes (RFC 6238 over RFC 4226): SHA-1, 6 digits, 30 seconds. The defaults
// every authenticator app supports. Pure, no I/O.

export const TOTP = { digits: 6, stepSeconds: 30, secretBytes: 20, windowSteps: 1 } as const;
export const MFA_RULES = {
  /** How long a verified code opens the admin console (08-authentication §10). */
  freshSeconds: 12 * 60 * 60,
  recoveryCodes: 10,
  recoveryCodeLength: 10,
  maxAttempts: 5,
  lockSeconds: 15 * 60,
} as const;

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

export function base32Decode(text: string): Buffer {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of text.replace(/=+$/, '').toUpperCase()) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new Error('Not base32');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

export const newTotpSecret = (): string => base32Encode(randomBytes(TOTP.secretBytes));

export const totpStep = (at: Date): number => Math.floor(at.getTime() / 1000 / TOTP.stepSeconds);

/** The code of one 30-second step. `digits` only differs in the RFC's own examples. */
export function totpCode(secret: Uint8Array, step: number, digits: number = TOTP.digits): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', secret).update(counter).digest();
  const offset = mac[mac.length - 1]! & 15;
  const number = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(number % 10 ** digits).padStart(digits, '0');
}

/**
 * The step a code belongs to, or null. Accepts one step of clock drift either way and nothing at
 * or before `lastUsedStep`, so a code that was seen once is worthless.
 */
export function matchTotp(
  secretBase32: string,
  code: string,
  now: Date,
  lastUsedStep: number | null,
): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const secret = base32Decode(secretBase32);
  const current = totpStep(now);
  let found: number | null = null;
  for (let d = -TOTP.windowSteps; d <= TOTP.windowSteps; d += 1) {
    const step = current + d;
    const same = timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(code));
    if (same && (lastUsedStep === null || step > lastUsedStep)) found ??= step;
  }
  return found;
}

/** What the QR code holds (the de-facto Key URI format). */
export function totpUri(secretBase32: string, account: string, issuer: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const query = new URLSearchParams({
    secret: secretBase32,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP.digits),
    period: String(TOTP.stepSeconds),
  });
  // Some apps show a plus sign literally: spaces must be %20.
  return `otpauth://totp/${label}?${query.toString().replaceAll('+', '%20')}`;
}

/** `ABCDE-FGHIJ`: 50 bits each, single use. */
export function newRecoveryCodes(): string[] {
  return Array.from({ length: MFA_RULES.recoveryCodes }, () => {
    let code = '';
    for (let i = 0; i < MFA_RULES.recoveryCodeLength; i += 1) code += BASE32[randomInt(32)];
    return `${code.slice(0, 5)}-${code.slice(5)}`;
  });
}

/** Upper case without separators, or null when it cannot be a recovery code. */
export function normalizeRecoveryCode(input: string): string | null {
  const code = input.replace(/[\s-]/g, '').toUpperCase();
  return /^[A-Z2-7]{10}$/.test(code) ? code : null;
}

export const isMfaFresh = (verifiedAt: Date | null, now: Date): boolean =>
  verifiedAt !== null && now.getTime() - verifiedAt.getTime() < MFA_RULES.freshSeconds * 1000;
