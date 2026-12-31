import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  isMfaFresh,
  matchTotp,
  newRecoveryCodes,
  newTotpSecret,
  normalizeRecoveryCode,
  totpCode,
  totpStep,
  totpUri,
} from './totp.js';

const RFC_SECRET = Buffer.from('12345678901234567890');

describe('TOTP (RFC 6238)', () => {
  it.each([
    [59, '94287082'],
    [1_111_111_109, '07081804'],
    [1_111_111_111, '14050471'],
    [1_234_567_890, '89005924'],
    [2_000_000_000, '69279037'],
    [20_000_000_000, '65353130'],
  ])('matches the RFC example at %i s', (seconds, code) => {
    expect(totpCode(RFC_SECRET, totpStep(new Date(seconds * 1000)), 8)).toBe(code);
  });

  it('round-trips base32 (RFC 4648 example and random secrets)', () => {
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    const secret = newTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Encode(base32Decode(secret))).toBe(secret);
  });

  const secret = base32Encode(RFC_SECRET);
  const now = new Date(1_800_000_000_000);
  const step = totpStep(now);
  const at = (s: number) => totpCode(RFC_SECRET, s);

  it('accepts one step of clock drift, not two', () => {
    expect(matchTotp(secret, at(step), now, null)).toBe(step);
    expect(matchTotp(secret, at(step - 1), now, null)).toBe(step - 1);
    expect(matchTotp(secret, at(step + 1), now, null)).toBe(step + 1);
    expect(matchTotp(secret, at(step - 2), now, null)).toBeNull();
    expect(matchTotp(secret, at(step + 2), now, null)).toBeNull();
  });

  it('never accepts a step twice, nor an older one', () => {
    expect(matchTotp(secret, at(step), now, step)).toBeNull();
    expect(matchTotp(secret, at(step - 1), now, step)).toBeNull();
    expect(matchTotp(secret, at(step + 1), now, step)).toBe(step + 1);
  });

  it('refuses anything that is not six digits', () => {
    for (const bad of ['', '12345', '1234567', 'abcdef', ' 12345']) {
      expect(matchTotp(secret, bad, now, null)).toBeNull();
    }
  });

  it('builds the link authenticator apps read', () => {
    expect(totpUri('ABC', 'a@b.test', 'Lead Agent')).toBe(
      'otpauth://totp/Lead%20Agent:a%40b.test?secret=ABC&issuer=Lead%20Agent&algorithm=SHA1&digits=6&period=30',
    );
  });
});

describe('recovery codes and freshness', () => {
  it('makes ten different codes that survive retyping', () => {
    const codes = newRecoveryCodes();
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
      expect(normalizeRecoveryCode(` ${code.toLowerCase()} `)).toBe(code.replace('-', ''));
    }
    expect(normalizeRecoveryCode('123456')).toBeNull();
  });

  it('a check lasts 12 hours', () => {
    const now = new Date();
    const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
    expect(isMfaFresh(null, now)).toBe(false);
    expect(isMfaFresh(ago(11 * 60 + 59), now)).toBe(true);
    expect(isMfaFresh(ago(12 * 60 + 1), now)).toBe(false);
  });
});
